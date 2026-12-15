import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppConfig } from '../../src/config/config';
import { DbService } from '../../src/db/db.service';
import { Reconciler } from '../../src/modules/discovery/reconciler';
import { ScanPartJob, ScanService } from '../../src/modules/discovery/scan.service';
import { EventApplierService } from '../../src/modules/events/event-applier.service';
import { EventIntakeService } from '../../src/modules/events/event-intake.service';
import { InventoryEvent, InventoryEventJob } from '../../src/modules/events/event.types';
import { FindingEvent, FindingsService } from '../../src/modules/findings/findings.service';
import { DETECTORS } from '../../src/modules/findings/detectors';
import { Resource } from '../../src/modules/inventory-client/inventory.types';
import { ResourceStore } from '../../src/modules/inventory-store/resource-store';
import { Q } from '../../src/queue/queues';
import { FakeInventoryClient } from '../fakes/fake-inventory-client';
import { RecordingQueue, modelOf, res, simAccount } from '../support/fixtures';
import { freshTestDb, testDbUrl } from '../support/test-db';

/**
 * Our own scenarios, independent of the simulator's: a random account that
 * changes at random, with its webhooks dropped, duplicated, reordered and
 * delayed past scans (some until after the very last scan); changes that send
 * no event; random unreadable slices; changes made while a scan is half done.
 *
 * Checked after every delivery and every scan, throughout:
 *   - nothing we mark deleted still exists in the account;
 *   - a resource's version never goes backwards, and never passes the account's;
 *   - at the account's own version, our copy is identical to it;
 *   - a delivered deletion event has deleted its resource.
 *
 * And every scenario must end where the account is:
 *
 *   1. the model equals the account (same live resources, versions, attributes);
 *   2. the open findings are exactly what the detectors find on the TRUE account;
 *   3. each problem's events alternate opened / resolved, starting with opened,
 *      and the last one matches whether it is open now.
 *
 * FUZZ_SEEDS=200 runs more scenarios (default 30); a failure prints its seed.
 */
const SEEDS = Number(process.env.FUZZ_SEEDS ?? 30);
const STEPS = 40;
const REGIONS = ['us-east-1', 'eu-west-1'];
const AWS_ADMIN = 'arn:aws:iam::aws:policy/AdministratorAccess';

/** Small deterministic PRNG, so a failing seed reproduces exactly. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    chance: (p: number) => next() < p,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: T[]): T => xs[Math.floor(next() * xs.length)],
  };
}
type Rng = ReturnType<typeof rng>;

// ---- bucket policies, public and not, including the tricky forms ----------
const stmt = (extra: object) => ({ Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*', ...extra });
const POLICIES: (object | null)[] = [
  null,
  { Statement: [stmt({})] }, // public
  { Statement: [stmt({ Condition: { IpAddress: { 'aws:SourceIp': '0.0.0.0/0' } } })] }, // public
  { Statement: [stmt({ Principal: undefined, NotPrincipal: { AWS: 'arn:aws:iam::123456789012:root' } })] }, // public
  { Statement: [stmt({ Condition: { 'ForAllValues:StringEquals': { 'aws:PrincipalOrgID': 'o-1' } } })] }, // public
  { Statement: [stmt({ Condition: { StringEquals: { 'aws:SourceVpc': 'vpc-1' } } })] }, // private
  { Statement: [stmt({ Condition: { IpAddress: { 'aws:SourceIp': '10.0.0.0/8' } } })] }, // private
  { Statement: [{ ...stmt({}), Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }] }, // private
];

/** The account and the event stream it produces. */
class World {
  readonly fake: FakeInventoryClient;
  readonly snapshots: boolean;
  /** Webhooks emitted and not yet delivered, with the step they may arrive from (Infinity: after the last scan). */
  pending: { event: InventoryEvent; due: number }[] = [];
  private seq = 0;
  step = 0;

  constructor(private readonly r: Rng) {
    this.snapshots = r.chance(0.5);
    this.fake = new FakeInventoryClient(simAccount(REGIONS, { snapshots: this.snapshots }), 3);
    this.build();
  }

  get(arn: string) {
    return this.fake.resources.get(arn);
  }
  all(type?: string) {
    return [...this.fake.resources.values()].filter((x) => !type || x.type === type);
  }

  private build() {
    const r = this.r;
    const policies = [
      { ...res('iam:policy', 'AdministratorAccess', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }), arn: AWS_ADMIN },
      res('iam:policy', 'god-mode', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: '*:*', Resource: '*' }] } }),
      res('iam:policy', 'read-only', 'global', { Document: { Statement: [{ Effect: 'Allow', Action: ['s3:Get*'], Resource: '*' }] } }),
    ];
    this.fake.put(...policies);
    for (let i = 0; i < 6; i++) {
      const role = res('iam:role', `role-${i}`, 'global', { RoleName: `role-${i}`, AttachedPolicies: this.someAttachments() });
      this.fake.put(role);
      if (r.chance(0.5)) this.fake.put(res('iam:instance-profile', `profile-${i}`, 'global', { Roles: [{ Arn: role.arn }] }));
    }
    for (const region of REGIONS) {
      const vpc = `vpc-${region}`;
      this.fake.put(
        res('ec2:vpc', vpc, region, { VpcId: vpc }),
        res('ec2:internet-gateway', `igw-${region}`, region, { Attachments: [{ VpcId: vpc }] }),
        ...['pub', 'priv', 'main'].map((k) => res('ec2:subnet', `subnet-${k}-${region}`, region, { SubnetId: `subnet-${k}-${region}`, VpcId: vpc })),
        this.table(`rtb-main-${region}`, region, [{ Main: true }], r.chance(0.5)),
        this.table(`rtb-pub-${region}`, region, [{ SubnetId: `subnet-pub-${region}` }], true),
        this.table(`rtb-priv-${region}`, region, [{ SubnetId: `subnet-priv-${region}` }], false),
      );
      for (let i = 0; i < 4; i++) this.fake.put(this.newInstance(region));
      for (let i = 0; i < 3; i++) this.fake.put(this.newVolume(region), this.newAddress(region));
      if (this.snapshots) for (let i = 0; i < 2; i++) this.fake.put(this.newSnapshot(region));
      for (let i = 0; i < 2; i++) this.fake.put(res('lambda:function', `fn-${region}-${i}`, region, { Role: r.pick(this.all('iam:role')).arn }));
    }
    for (let i = 0; i < 6; i++) this.fake.put(this.newBucket());
  }

  private someAttachments() {
    const arns = [AWS_ADMIN, res('iam:policy', 'god-mode', 'global').arn, res('iam:policy', 'read-only', 'global').arn];
    return arns.filter(() => this.r.chance(0.3)).map((PolicyArn) => ({ PolicyArn }));
  }
  private table(id: string, region: string, Associations: object[], igw: boolean) {
    const routes: object[] = [{ DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local', State: 'active' }];
    if (igw) routes.push({ DestinationCidrBlock: '0.0.0.0/0', GatewayId: `igw-${region}`, State: this.r.chance(0.15) ? 'blackhole' : 'active' });
    return res('ec2:route-table', id, region, { RouteTableId: id, VpcId: `vpc-${region}`, Associations, Routes: routes });
  }
  private id(prefix: string) {
    return `${prefix}-${++this.seq}`;
  }
  private newInstance(region: string) {
    const profile = this.r.chance(0.5) ? this.r.pick(this.all('iam:instance-profile')) : undefined;
    return res('ec2:instance', this.id('i'), region, {
      SubnetId: `subnet-${this.r.pick(['pub', 'priv', 'main'])}-${region}`, VpcId: `vpc-${region}`,
      State: { Name: 'running' }, ...(profile ? { IamInstanceProfile: { Arn: profile.arn } } : {}),
    });
  }
  private newVolume(region: string) {
    const inst = this.all('ec2:instance').filter((x) => x.region === region);
    const attached = inst.length > 0 && this.r.chance(0.5);
    return res('ec2:volume', this.id('vol'), region, attached
      ? { State: 'in-use', Attachments: [{ InstanceId: this.r.pick(inst).id, State: 'attached' }] }
      : { State: 'available', Attachments: [] });
  }
  private newAddress(region: string) {
    const inst = this.all('ec2:instance').filter((x) => x.region === region);
    return res('ec2:address', this.id('eipalloc'), region, inst.length && this.r.chance(0.5)
      ? { AllocationId: 'x', InstanceId: this.r.pick(inst).id, AssociationId: this.id('eipassoc') }
      : { AllocationId: 'x' });
  }
  private newSnapshot(region: string) {
    return res('ec2:snapshot', this.id('snap'), region, { CreateVolumePermission: this.r.chance(0.4) ? [{ Group: 'all' }] : [] });
  }
  private newBucket() {
    const name = this.id('bucket');
    const policy = this.r.pick(POLICIES);
    return { ...res('s3:bucket', name, 'global', {
      Name: name,
      Policy: policy === null ? null : JSON.stringify(policy),
      PublicAccessBlock: this.r.chance(0.2) ? { RestrictPublicBuckets: true, IgnorePublicAcls: true } : null,
      Grants: this.r.chance(0.15) ? [{ Grantee: { URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }, Permission: 'READ' }] : [],
    }), region: this.r.pick(REGIONS) }; // global, but reports its own region
  }

  /** One random change to the account, and the webhook(s) it may send. */
  mutate() {
    const r = this.r;
    const op = r.next();
    const kinds = ['s3:bucket', 'iam:role', 'ec2:route-table', 'ec2:volume', 'ec2:address', 'ec2:instance', ...(this.snapshots ? ['ec2:snapshot'] : [])];
    if (op < 0.2) {
      const region = r.pick(REGIONS);
      const created = r.pick([() => this.newBucket(), () => this.newInstance(region), () => this.newVolume(region), () => this.newAddress(region),
        ...(this.snapshots ? [() => this.newSnapshot(region)] : [])])();
      this.fake.put(created);
      this.emit('resource.created', created, { resource: structuredClone(created) });
      return;
    }
    const candidates = this.all(r.pick(kinds));
    if (candidates.length === 0) return;
    const target = r.pick(candidates);
    if (op < 0.35 && target.type !== 'ec2:route-table' && target.type !== 'iam:role') {
      this.fake.remove(target.arn);
      // Many deletions send no event: only a complete scan can find them.
      if (!r.chance(0.3)) this.emit('resource.deleted', { ...target, version: target.version + 1 });
      return;
    }
    const next: Resource = structuredClone({ ...target, version: target.version + 1 });
    const a = next.attributes;
    let changedEvent: [string, object] | null = null;
    switch (target.type) {
      case 's3:bucket': {
        const policy = r.pick(POLICIES);
        a.Policy = policy === null ? null : JSON.stringify(policy);
        if (r.chance(0.3)) a.PublicAccessBlock = r.chance(0.5) ? { RestrictPublicBuckets: true, IgnorePublicAcls: true } : null;
        changedEvent = ['s3.bucket.policy.changed', {}];
        break;
      }
      case 'iam:role': {
        a.AttachedPolicies = this.someAttachments();
        if (r.chance(0.2)) a.RolePolicyList = r.chance(0.5) ? [{ PolicyName: 'inline', PolicyDocument: { Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] } }] : [];
        changedEvent = [r.chance(0.5) ? 'iam.policy.attached' : 'iam.policy.detached', { policyArn: AWS_ADMIN }];
        break;
      }
      case 'ec2:route-table': {
        const igw = !(a.Routes as object[]).some((x) => (x as { GatewayId?: string }).GatewayId?.startsWith('igw-'));
        Object.assign(a, this.table(target.id, target.region, a.Associations as object[], igw).attributes);
        break;
      }
      case 'ec2:volume': {
        const inst = this.all('ec2:instance').filter((x) => x.region === target.region);
        Object.assign(a, a.State === 'available' && inst.length
          ? { State: 'in-use', Attachments: [{ InstanceId: r.pick(inst).id, State: 'attached' }] }
          : { State: 'available', Attachments: [] });
        break;
      }
      case 'ec2:address': {
        if (a.InstanceId) { delete a.InstanceId; delete a.AssociationId; } else { a.NetworkInterfaceId = this.id('eni'); }
        break;
      }
      case 'ec2:instance': {
        if (r.chance(0.2)) a.State = { Name: 'terminated' };
        else a.SubnetId = `subnet-${r.pick(['pub', 'priv', 'main'])}-${target.region}`;
        break;
      }
      case 'ec2:snapshot': {
        a.CreateVolumePermission = (a.CreateVolumePermission as object[]).length ? [] : [{ Group: 'all' }];
        changedEvent = ['ec2.snapshot.permission.changed', {}];
        break;
      }
    }
    this.fake.put(next);
    // Sometimes the event carries the resource, sometimes it only says "changed".
    if (changedEvent && r.chance(0.5)) this.emit(changedEvent[0], next, changedEvent[1]);
    else this.emit('resource.updated', next, { resource: structuredClone(next) });
  }

  /** Queues a webhook: 10% never sent, 10% held until after the last scan, 30% sent twice, the rest delayed 0-6 steps. */
  private emit(type: string, r: Resource, extra: object = {}) {
    if (this.r.chance(0.1)) return; // "not every change sends an event"
    const event = {
      eventId: `evt_${++this.seq}`, type, occurredAt: new Date().toISOString(), arn: r.arn, resourceType: r.type,
      region: r.region, accountId: r.accountId, version: r.version, ...extra,
    } as InventoryEvent;
    const veryLate = this.r.chance(0.1);
    const copies = this.r.chance(0.3) ? 2 : 1;
    for (let i = 0; i < copies; i++) this.pending.push({ event, due: veryLate ? Infinity : this.step + this.r.int(7) });
  }

  /** Events due by `step`, in random order. */
  takeDue(step = this.step): InventoryEvent[] {
    const due = this.pending.filter((p) => p.due <= step);
    this.pending = this.pending.filter((p) => !due.includes(p));
    for (let i = due.length - 1; i > 0; i--) {
      const j = this.r.int(i + 1);
      [due[i], due[j]] = [due[j], due[i]];
    }
    return due.map((p) => p.event);
  }
}

describe.skipIf(!testDbUrl)(`fuzz: our own random scenarios, ${SEEDS} seeds (real Postgres)`, () => {
  let pool: Pool;
  let db: DbService;
  beforeAll(async () => {
    pool = await freshTestDb();
    db = new DbService({ DATABASE_URL: testDbUrl } as AppConfig);
  });
  afterAll(async () => {
    await db?.onModuleDestroy();
    await pool?.end();
  });

  const only = process.env.FUZZ_ONLY ? [Number(process.env.FUZZ_ONLY)] : null;
  for (const seed of only ?? Array.from({ length: SEEDS }, (_, i) => i + 1)) {
    it(`seed ${seed}: ends exactly where the account is`, async () => {
      await pool.query('TRUNCATE resources, relationships, scan_jobs, received_events, findings CASCADE');
      const r = rng(seed);
      const world = new World(r);
      const queue = new RecordingQueue();
      const store = new ResourceStore();
      const config = { INVENTORY_REGIONS: REGIONS, SCAN_TIMEOUT_MINUTES: 15, SCAN_PART_STALE_SECONDS: 60 };
      const scans = new ScanService(db, queue, world.fake, store, new Reconciler(store), config);
      const intake = new EventIntakeService(db, queue);
      const applier = new EventApplierService(db, store, world.fake, queue);
      const findings = new FindingsService(db, queue);
      const findingEvents: FindingEvent[] = [];
      const lastVersion = new Map<string, number>();
      const deletedByEvent = new Set<string>();

      /** The properties that must hold at every moment, not only at the end. */
      const checkSafety = async (when: string) => {
        const { rows } = await pool.query('SELECT arn, version, deleted, deleted_reason, attributes FROM resources');
        for (const row of rows) {
          const where = `seed ${seed}, ${when}: ${row.arn}`;
          const truth = world.get(row.arn);
          expect(row.version, `${where}: version went backwards`).toBeGreaterThanOrEqual(lastVersion.get(row.arn) ?? 0);
          lastVersion.set(row.arn, row.version);
          if (row.deleted) {
            expect(truth, `${where}: marked deleted (${row.deleted_reason}) but it exists`).toBeUndefined();
          } else if (truth) {
            expect(row.version, `${where}: version ahead of the account`).toBeLessThanOrEqual(truth.version);
            if (row.version === truth.version) {
              expect(row.attributes, `${where}: same version, different data`).toEqual(JSON.parse(JSON.stringify(truth.attributes)));
            }
          }
        }
        const deleted = new Set(rows.filter((x) => x.deleted).map((x) => x.arn));
        for (const arn of deletedByEvent) expect(deleted.has(arn), `seed ${seed}, ${when}: deletion event delivered, ${arn} still live`).toBe(true);
      };

      const deliver = async (events: InventoryEvent[]) => {
        for (const e of events) await intake.accept(e);
        for (const job of queue.take(Q.inventoryEvent) as InventoryEventJob[]) {
          await applier.apply(job);
          if (job.event.type === 'resource.deleted') deletedByEvent.add(job.event.arn);
        }
        await checkSafety('after delivering events');
      };
      const evaluate = async () => {
        queue.take(Q.findingsEvaluate);
        await findings.evaluate(`fuzz step ${world.step}`);
        findingEvents.push(...(queue.take(Q.findingEvents) as FindingEvent[]));
      };
      /** A full scan, with the account changing and events arriving while its parts run. */
      const scan = async (opts: { interleave: boolean }) => {
        const id = await scans.start({ trigger: 'manual' });
        if (id === null) return;
        const parts = queue.take(Q.scanPart) as ScanPartJob[];
        for (let i = parts.length - 1; i > 0; i--) {
          const j = r.int(i + 1);
          [parts[i], parts[j]] = [parts[j], parts[i]];
        }
        for (const [i, p] of parts.entries()) {
          await scans.runPart(p);
          if (opts.interleave && i % 7 === 3) {
            if (r.chance(0.5)) {
              // A change while the scan runs; half the time its webhook arrives at once,
              // possibly for a resource whose slice this scan has already listed.
              const before = world.pending.length;
              world.mutate();
              if (r.chance(0.5)) for (const p of world.pending.slice(before)) if (p.due !== Infinity) p.due = world.step;
            }
            await deliver(world.takeDue());
          }
        }
        for (const f of queue.take(Q.scanFinalize)) await scans.finalize(f);
        await checkSafety('after a scan');
      };

      await scan({ interleave: false }); // the initial scan
      await evaluate();
      for (world.step = 1; world.step <= STEPS; world.step++) {
        const n = 1 + r.int(3);
        for (let i = 0; i < n; i++) world.mutate();
        // Access comes and goes: a random slice unreadable for a while.
        if (r.chance(0.15)) world.fake.denied.clear();
        if (r.chance(0.15)) world.fake.deny(r.pick(['ec2:volume', 'ec2:route-table', 'ec2:instance', 'ec2:address']), r.pick(REGIONS));
        if (r.chance(0.1)) world.fake.deny(r.pick(['s3:bucket', 'iam:role', 'iam:policy']), null);
        await deliver(world.takeDue());
        if (r.chance(0.25)) await scan({ interleave: true });
        if (r.chance(0.6)) await evaluate();
      }

      // Wind down: access restored, events still in flight delivered, one complete scan,
      // then the very late events, which all happened BEFORE that scan.
      world.fake.denied.clear();
      await deliver(world.takeDue(STEPS + 100));
      await new Promise((res) => setTimeout(res, 5)); // the scan starts strictly after those events
      await scan({ interleave: false });
      await deliver(world.takeDue(Infinity));
      await evaluate();

      // 1. The model is the account.
      const { rows: live } = await pool.query('SELECT arn, version, attributes FROM resources WHERE NOT deleted ORDER BY arn');
      const truth = world.all().sort((x, y) => x.arn.localeCompare(y.arn));
      const ghosts = live.filter((x) => !world.get(x.arn)).map((x) => x.arn);
      for (const arn of ghosts) {
        // Enough history to see how it came back: its row, its events, the scans.
        const row = (await pool.query('SELECT version, deleted_reason, absent_as_of, last_seen_scan_job_id, last_seen_at, last_event_at, updated_at FROM resources WHERE arn = $1', [arn])).rows[0];
        const evts = (await pool.query('SELECT event_type, version, occurred_at, received_at, processed_at, outcome, detail FROM received_events WHERE arn = $1 ORDER BY processed_at', [arn])).rows;
        const scansRun = (await pool.query('SELECT id, status, started_at, finished_at, deleted_count FROM scan_jobs ORDER BY id DESC LIMIT 3')).rows;
        console.log(JSON.stringify({ seed, ghost: arn, row, events: evts, lastScans: scansRun }, null, 1));
      }
      expect(live.map((x) => x.arn), `seed ${seed}: live resources`).toEqual(truth.map((x) => x.arn));
      for (const [i, t] of truth.entries()) {
        expect(live[i].version, `seed ${seed}: version of ${t.arn}`).toBe(t.version);
        expect(live[i].attributes, `seed ${seed}: attributes of ${t.arn}`).toEqual(JSON.parse(JSON.stringify(t.attributes)));
      }

      // 2. Open findings are what the detectors find on the TRUE account.
      const trueModel = modelOf(truth);
      const expected = DETECTORS.flatMap((d) => d.detect(trueModel).problems.map((p) => `${d.kind} ${p.arn}`)).sort();
      const { rows: open } = await pool.query("SELECT kind || ' ' || resource_arn AS k FROM findings WHERE status = 'open' ORDER BY 1");
      expect(open.map((x) => x.k), `seed ${seed}: open findings`).toEqual(expected);
      expect(expected.length, `seed ${seed}: the scenario should produce findings`).toBeGreaterThan(0);

      // 3. Each problem's events alternate opened / resolved, ending where it is now.
      const byKey = new Map<string, string[]>();
      for (const e of findingEvents) {
        const k = `${e.kind} ${e.resourceArn}`;
        (byKey.get(k) ?? byKey.set(k, []).get(k)!).push(e.type);
      }
      for (const [k, types] of byKey) {
        types.forEach((t, i) => expect(t, `seed ${seed}: event ${i} of ${k} (${types.join(', ')})`).toBe(i % 2 === 0 ? 'finding.opened' : 'finding.resolved'));
        expect(types[types.length - 1] === 'finding.opened', `seed ${seed}: last event of ${k}`).toBe(expected.includes(k));
      }
      for (const k of expected) expect(byKey.has(k), `seed ${seed}: ${k} was opened`).toBe(true);
    }, 60_000);
  }
});
