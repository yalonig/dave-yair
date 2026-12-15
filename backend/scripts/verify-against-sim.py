"""
End-to-end verifier: compares everything our backend stored with the
simulator's real state. Independent of the backend's code: it re-reads the
sim over HTTP and re-derives the expected findings from raw attributes.
Usage:  PGPASSWORD=dave python3 backend/scripts/verify-against-sim.py http://localhost:4000 dave
Needs:  python3 and the psql client. PGHOST / PGPORT / PGUSER default to 127.0.0.1 / 5432 / dave.
"""
import json, os, subprocess, sys, time, urllib.request, urllib.parse, collections

SIM, DB = sys.argv[1], sys.argv[2]
problems = []
def bad(msg): problems.append(msg)

def get(path):
    for _ in range(30):
        try:
            return json.load(urllib.request.urlopen(SIM + path, timeout=10))
        except urllib.error.HTTPError as e:
            if e.code == 403: return None
            if e.code == 404: return 'NOT_FOUND'
            time.sleep(float(e.headers.get('retry-after') or 1))
    raise RuntimeError('sim unreachable: ' + path)

def sql(q):
    out = subprocess.run(['psql', '-h', os.environ.get('PGHOST', '127.0.0.1'), '-p', os.environ.get('PGPORT', '5432'),
                          '-U', os.environ.get('PGUSER', 'dave'), '-d', DB, '-Atc', q], capture_output=True, text=True)
    if out.returncode: raise RuntimeError(out.stderr)
    return out.stdout.strip()

def rows(q):
    s = sql(f"select coalesce(json_agg(t), '[]') from ({q}) t")
    return json.loads(s)

# ---------------------------------------------------------------- ground truth
state = get('/admin/state'); catalog = get('/v1/catalog')
denied = state['deniedSlice']
GLOBAL = {t['type'] for t in catalog['resourceTypes'] if t['scope'] == 'global'}
sim = {}
for t in catalog['resourceTypes']:
    for region in ([None] if t['scope'] == 'global' else catalog['regions']):
        cursor = None
        while True:
            q = f"/v1/resources?type={t['type']}&limit=100" + (f"&region={region}" if region else '') + (f"&cursor={urllib.parse.quote(cursor)}" if cursor else '')
            page = get(q)
            if page is None: break
            for r in page['resources']: sim[r['arn']] = r
            cursor = page['nextCursor']
            if not cursor: break
def unreadable(rtype, region):
    return bool(denied) and rtype == denied['type'] and (rtype in GLOBAL or region == denied['region'])

# ---------------------------------------------------------------- 1. the account model
ours = {r['arn']: r for r in rows("select arn, resource_id as id, resource_type as type, region, version, deleted, deleted_reason, attributes from resources")}
live = {a: r for a, r in ours.items() if not r['deleted']}
missing = [a for a in sim if a not in live]
extra = [a for a, r in live.items() if a not in sim and not unreadable(r['type'], r['region'])]
version_mismatch = [a for a in sim if a in live and live[a]['version'] != sim[a]['version']]
attr_mismatch = [a for a in sim if a in live and live[a]['version'] == sim[a]['version'] and live[a]['attributes'] != sim[a]['attributes']]
for a in missing: bad(f'model: missing {a}')
for a in version_mismatch: bad(f"model: version {live[a]['version']} vs sim {sim[a]['version']} for {a}")
for a in attr_mismatch: bad(f'model: same version, different attributes: {a}')
# "extra" can be the documented limitation (silent deletion while a slice is unreadable): explain each.
limitation = []
for a in extra:
    if get('/v1/resources/' + urllib.parse.quote(a, safe='')) == 'NOT_FOUND' and denied:
        limitation.append(a)
    else:
        bad(f'model: extra {a}')

# ---------------------------------------------------------------- 2. relationships match attributes
edges = collections.defaultdict(set)
for e in rows("select e.from_arn, e.kind, e.target_ref from relationships e join resources r on r.arn = e.from_arn and not r.deleted"):
    edges[e['from_arn']].add((e['kind'], e['target_ref']))
deleted_with_edges = sql("select count(*) from relationships e join resources r on r.arn = e.from_arn and r.deleted")
if deleted_with_edges != '0': bad(f'relationships: {deleted_with_edges} edges hang off deleted resources')
no_edges = [a for a, r in live.items() if r['type'] in ('ec2:instance', 'ec2:subnet', 'lambda:function', 'iam:instance-profile') and not edges.get(a)]
for a in no_edges[:5]: bad(f'relationships: {a} has none')

# ---------------------------------------------------------------- 3. findings re-derived from the sim's raw attributes
def stmts(doc):
    if isinstance(doc, str):
        try: doc = json.loads(doc)
        except Exception: return []
    if not isinstance(doc, dict): return []
    s = doc.get('Statement', []); return s if isinstance(s, list) else [s]
L = lambda v: [v] if isinstance(v, str) else (v if isinstance(v, list) else [])
RESTRICT = {'aws:sourceip', 'aws:sourcevpc', 'aws:sourcevpce', 'aws:sourcearn', 'aws:sourceaccount', 'aws:principalorgid', 'aws:principalaccount', 'aws:principalarn'}
def everyone(p): return p == '*' or (isinstance(p, dict) and '*' in L(p.get('AWS')))
def restricted(c): return isinstance(c, dict) and any(k.lower() in RESTRICT for ops in c.values() if isinstance(ops, dict) for k in ops)
def admin_stmt(s):
    # Every action, iam:* (it can grant itself admin), or everything except a few non-IAM actions.
    if s.get('Effect') != 'Allow' or '*' not in L(s.get('Resource')): return False
    acts = {a.lower() for a in L(s.get('Action'))}
    if acts & {'*', '*:*', 'iam:*'}: return True
    if s.get('NotAction') is not None:
        return not any(a.lower() == '*' or a.lower().startswith('iam:') for a in L(s.get('NotAction')))
    return False
def admin_doc(d): return any(admin_stmt(s) for s in stmts(d))
by_id = {r['id']: r for r in sim.values()}; by_arn = sim
expected = set()
for r in sim.values():
    a, t = r['attributes'], r['type']
    if t == 's3:bucket':
        pab = a.get('PublicAccessBlock') or {}
        if not pab.get('RestrictPublicBuckets') and any(s.get('Effect') == 'Allow' and everyone(s.get('Principal')) and not restricted(s.get('Condition')) for s in stmts(a.get('Policy'))):
            expected.add(('public-s3-bucket', r['arn']))
    elif t == 'iam:role':
        attached = [p['PolicyArn'] for p in a.get('AttachedPolicies', [])]
        if any((by_arn.get(p) and admin_doc(by_arn[p]['attributes'].get('Document'))) or p == 'arn:aws:iam::aws:policy/AdministratorAccess' for p in attached) \
           or any(admin_doc(p.get('PolicyDocument')) for p in a.get('RolePolicyList', [])):
            expected.add(('iam-role-admin-access', r['arn']))
    elif t == 'ec2:instance' and (a.get('State') or {}).get('Name') not in ('terminated', 'shutting-down'):
        sn = by_id.get(a.get('SubnetId'))
        if not sn: continue
        tables = [x for x in sim.values() if x['type'] == 'ec2:route-table' and x['attributes'].get('VpcId') == sn['attributes']['VpcId']]
        tab = next((x for x in tables if any(s.get('SubnetId') == sn['id'] for s in x['attributes']['Associations'])), None) \
              or next((x for x in tables if any(s.get('Main') for s in x['attributes']['Associations'])), None)
        if tab and any(rt.get('DestinationCidrBlock') in ('0.0.0.0/0',) and str(rt.get('GatewayId', '')).startswith('igw-') and rt.get('State', 'active') == 'active' for rt in tab['attributes']['Routes']):
            expected.add(('ec2-instance-in-public-subnet', r['arn']))
    elif t == 'ec2:volume':
        if not any(x.get('State', 'attached') in ('attached', 'attaching') for x in a.get('Attachments', [])) and a.get('State') != 'in-use':
            expected.add(('ebs-volume-unattached', r['arn']))
    elif t == 'ec2:address':
        if not (a.get('AssociationId') or a.get('InstanceId') or a.get('NetworkInterfaceId')):
            expected.add(('elastic-ip-unattached', r['arn']))
    elif t == 'ec2:snapshot':
        if any(p.get('Group') == 'all' for p in a.get('CreateVolumePermission') or []):
            expected.add(('ebs-snapshot-public', r['arn']))
open_f = {(f['kind'], f['resource_arn']) for f in rows("select kind, resource_arn from findings where status = 'open'")}
frozen = {(k, a) for k, a in open_f if a in live and unreadable(live[a]['type'], live[a]['region'])}
for k, a in sorted(expected - open_f): bad(f'findings: expected open, is not: {k} {a}')
for k, a in sorted(open_f - expected - frozen):
    if a not in limitation: bad(f'findings: open but should not be: {k} {a}')

# ---------------------------------------------------------------- 4. each problem opened once, resolved once
dupe_open = sql("select count(*) from (select kind, resource_arn from findings where status='open' group by 1,2 having count(*) > 1) x")
if dupe_open != '0': bad(f'findings: {dupe_open} problems open twice')
evts = rows("select data->>'type' as type, (data->>'findingId')::int as id from pgboss.job where name = 'finding-events'")
per = collections.defaultdict(collections.Counter)
for e in evts: per[e['id']][e['type']] += 1
fs = {f['id']: f for f in rows("select id, status from findings")}
for fid, f in fs.items():
    c = per.get(fid, collections.Counter())
    want = {'finding.opened': 1, 'finding.resolved': 1 if f['status'] == 'resolved' else 0}
    if c['finding.opened'] != want['finding.opened'] or c['finding.resolved'] != want['finding.resolved']:
        bad(f'events: finding {fid} ({f["status"]}) has {dict(c)}')
not_done = sql("select count(*) from pgboss.job where name = 'finding-events' and state <> 'completed'")
if not_done != '0': bad(f'events: {not_done} finding events not consumed')

# ---------------------------------------------------------------- 5. webhooks, scans, dead letters
unprocessed = sql("select count(*) from received_events where processed_at is null")
if unprocessed != '0': bad(f'webhooks: {unprocessed} events never processed')
running = sql("select count(*) from scan_jobs where status = 'running' and started_at < now() - interval '2 minutes'")
if running != '0': bad(f'scans: {running} stuck running')
dlq = sql("select count(*) from dead_letters")
if dlq != '0': bad(f'dead letters: {dlq}')

# ---------------------------------------------------------------- report
summary = {
    'sim': {'step': f"{state['step']}/{state['totalSteps']}", 'readable': len(sim), 'denied': denied},
    'model': {'live': len(live), 'tombstones': len(ours) - len(live), 'missing': len(missing), 'extra': len(extra), 'explained_by_known_limitation': limitation, 'version_mismatch': len(version_mismatch), 'attribute_mismatch': len(attr_mismatch)},
    'findings': {'expected_from_sim': len(expected), 'open': len(open_f), 'frozen_unreadable': len(frozen), 'by_kind': dict(collections.Counter(k for k, _ in open_f)), 'resolved_total': sql("select count(*) from findings where status='resolved'")},
    'events': json.loads(sql("select coalesce(json_object_agg(outcome, n), '{}') from (select outcome, count(*) n from received_events group by 1) x")),
    'webhook_deliveries': sql("select sum(deliveries) || ' deliveries for ' || count(*) || ' events' from received_events"),
    'scans': json.loads(sql("select coalesce(json_object_agg(status, n), '{}') from (select status, count(*) n from scan_jobs group by 1) x")),
    'deletions': json.loads(sql("select coalesce(json_object_agg(coalesce(deleted_reason,'?'), n), '{}') from (select deleted_reason, count(*) n from resources where deleted group by 1) x")),
}
print(json.dumps(summary, indent=1))
print('\nPROBLEMS:' if problems else '\nALL CHECKS PASSED')
for p in problems: print(' -', p)
