> **Working log**, kept while building, in the order things were decided and found. Early
> sections predate later renames (queues are now `inventory-event`, `scan-part`, ...; tables
> `scan_jobs` / `scan_job_parts`; relationships use `target_ref`). The current, authoritative
> description is [DESIGN.md](DESIGN.md).

# Architecture decisions (Phase 1)

## Stack
- TypeScript + NestJS (module-per-feature, as in backend/SUGGESTED.md)
- Postgres 16 as the single store: resource model, relationships, scans, findings
- pg-boss as the queue (lives in the same Postgres)
- Neo4j: left in compose but unused for now; possible read-only projection later
  (later: removed from compose and .env.example, since nothing used it)

## Why one store
Event dedupe, the version-guarded resource write, the findings diff and the
publish of finding events can all commit in ONE Postgres transaction (pg-boss
jobs are rows, so enqueueing inside the transaction is a transactional outbox).
No dual-write consistency problems between a DB, a graph DB and a broker.

## Processes (all in docker compose up)
| service       | role                                                        |
|---------------|-------------------------------------------------------------|
| api           | webhook receiver (verify, dedupe, enqueue, 2xx fast), health |
| worker        | scan parts, event apply, reconciliation, findings evaluation, scheduled rescans |
| findings-log  | consumes finding.opened / finding.resolved and logs them    |

## Queues
- `inventory.event`   webhook → worker
- `scan.part`         one job per (type, region); global types once
- `scan.finalize`     after all parts: mark scan complete/partial, reconcile deletions
- `findings.evaluate` singleton/debounced: re-run detectors after model changes
- `finding.events`    opened/resolved → findings-log

Delivery: at-least-once with retries and a dead-letter queue. Correctness comes
from idempotency (event-id dedupe + version guard), not from exactly-once delivery.

## Tables (first cut)
- `resources`      arn PK, id, type, region, account_id, version, deleted (tombstone),
                   tags, attributes jsonb, last_modified, last_seen_scan_id,
                   last_seen_at, last_event_at, updated_at
- `relationships`  from_arn, kind, to_id (attributes reference ids, resolved via resources.id)
- `scans`          id, started_at, finished_at, status, complete bool
- `scan_parts`     scan_id, type, region, status, pages, resource_count, error
- `received_events` event_id PK, received_at, outcome (applied/duplicate/stale)
- `findings`       kind, resource_arn, status open/resolved, opened_at, resolved_at, details;
                   at most one open finding per (kind, resource_arn)

## Extension points
- New resource type: one entry in the resource-type registry (scope, relationship extractor).
- New kind of problem: one detector file registered in the detector registry.

## Audit: traps and undocumented behaviour (read before Phases 3-8)
Found by reading the brief, the provided files and the simulator itself.
Rule: design against how AWS evaluates things, never against the sim's specific scenarios.

### Findings traps
- **Deny is not public.** A logs bucket has `Effect: Deny, Principal: "*"` (DenyInsecureTransport).
  Public = an `Allow` statement with Principal `*` / `{"AWS":"*"}`, and only if PublicAccessBlock
  (BlockPublicPolicy / RestrictPublicBuckets) does not neutralise it.
- **PublicAccessBlock blocks.** A "downloads" bucket has a public-read policy but blockAll = true: NOT public.
- **Main route table.** A subnet tagged `Tier: private` with no explicit route-table association
  uses the VPC's main table (association `Main: true`, no SubnetId), which gains
  `0.0.0.0/0 -> igw-`. That subnet is public; an instance in it (tagged private) is in a public subnet.
- **MapPublicIpOnLaunch is not "public subnet".** Public = route to an internet gateway (`igw-`, State active).
  A NAT gateway route is not.
- **Admin access has three shapes:** AWS-managed AdministratorAccess attached; an inline
  policy (`RolePolicyList`) with `Action: "*", Resource: "*"`; a customer-managed policy whose
  `Document` allows `*`. Policies are separate `iam:policy` resources: join role -> AttachedPolicies -> policy Document.
  "What uses it": instance -> IamInstanceProfile -> profile.Roles; lambda -> Role.
- **Names and tags lie:** `Tier: public/private`, `old-nat-eip`, `old-data` etc. Never read them.
- **Unattached:** volume with no Attachments / State available; address with no AssociationId/InstanceId.

### Protocol details
- Webhook timestamp is Unix **seconds**. Signature `v1=` + hex HMAC-SHA256(secret, `${ts}.${rawBody}`).
- Delivery timeout 2 s; retries 1/2/4/8/16 s; duplicates (~10%) and reordering (~10%) by default.
- `GET /v1/resources`: global types must NOT get `region` (400). Cursor is bound to type+region;
  a bad cursor is 400 `InvalidCursor` (not retryable: restart the part). Rate limit ~10 rps token bucket.
- 403 `AccessDenied` is per (type, region) slice, also on `GET /v1/resources/{arn}`.
- After `docker compose restart inventory-sim` versions restart at 1: stored data must be cleared.

### Undocumented in the README (exists in the sim)
- `GET /v1/catalog`: regions + resource types with scope (global/regional).
- `GET /v1/events?after=&limit=`: event log, 1 h retention, cursor bound to the sim's run
  (410 `CursorExpired` after a restart).
- `POST /admin/advance`, `POST /admin/reset`, `GET /admin/state`: test controls (use in E2E tests only).
- Hidden type **`ec2:snapshot`** (enabled by `SIM_ENABLE_SNAPSHOTS=true`) with
  `CreateVolumePermission` and event type **`ec2.snapshot.permission.changed`**.
  Reviewers test "with different settings": unknown types/events must be logged and acknowledged,
  never crash or retry forever. Good candidate for the worked "add a new type" example.

## Decisions taken after the audit
1. **ec2:snapshot supported**, plus a "public snapshot" finding (`CreateVolumePermission` with `Group: all`).
   This is the worked example of adding a resource type and a kind of problem.
2. **`/v1/catalog` used as a filter only.** A scan covers types that the catalog lists AND that we have
   a registry entry for; catalog types we don't support are logged as warnings; if the catalog call fails
   we fall back to our own registry. `/v1/events` (replay) is NOT used: rescans are the gap-filler the
   brief asks for. `/admin/*` is used only by tests.
3. **Tables renamed** `scans` -> `scan_jobs`, `scan_parts` -> `scan_job_parts` (migration 002; applied
   migrations are never edited).
4. **Unreadable slices keep their findings.** If a (type, region) slice is unreadable, findings on
   resources in it are neither opened nor resolved on the basis of missing data.

## The denied slice moves (found while testing Phase 5)
With the default settings the sim's timeline changes what is unreadable:
steps 1-5 deny `ec2:volume/us-east-1` (every scan partial: no deletions by absence),
steps 6-10 deny nothing (scans can be complete: deletions by absence happen),
step 11 denies `ec2:address/us-east-1`. Unattached-EIP findings there must stay open:
the addresses vanish from scans because we cannot read them, not because they are gone.
Reviewers use other settings, so nothing here may be hard-coded; the code only follows
"partial scan => no deletions" and "unreadable slice => findings unchanged".

## Known limitation: deletions while a slice is unreadable (kept the brief's rule on purpose)
**Rule (from the brief, implemented as written):** a scan where any part failed or was denied
infers no deletions at all.

**Consequence:** a resource deleted while some slice is unreadable, whose deletion event is
also lost, stays in our model until the next complete scan. With the default sim settings
the unreadable slice never clears after step 11, so such a resource would stay indefinitely.
Seen in the Phase 6 run: scans after step 11 were all partial.

**Why it's rare:** a deletion event (Phase 7) removes the resource immediately; the gap only
needs a lost event AND an unreadable slice. It errs the safe way (keeps something gone
rather than deleting something that exists).

**Better rule (for the design note, under "what the brief got wrong" + "next week"):**
reconcile per slice. A resource never moves between slices (type and region are fixed), so a
slice that was read successfully proves absence for its own resources, whatever happened to
other slices. Delete what each *succeeded* slice did not return (same "no event since scan
start" guard); skip only failed/denied slices. Equally safe, removes the limitation except
for deletions inside the unreadable slice itself. Not built: the brief states the
whole-scan rule explicitly and reviewers check that partial scans delete nothing.

## Phase 7 end-to-end finding: the limitation happened live; rescan default is now 1 minute
Full run (sim -> webhooks -> api -> queue -> worker, timeline at 15 s/step): the model matched
the sim exactly except one Lambda. It was deleted at step 8 with NO event; the only complete
scan read its slice 3 s earlier; from step 11 a slice was unreadable, so every later scan was
partial and the brief's rule blocked the deletion. This is the known limitation above, observed.
Mitigation within the brief's rule: rescan every 1 minute (was 3). With the sim's real 60 s
steps, the window between the last silent deletion (step 8) and the denial (step 11) is ~3 min,
so 1-minute rescans put 2-3 complete scans inside it. A scan is ~40 requests / ~5 s.
Per-slice reconciliation would have caught it at the next scan regardless (design note).

## Phase 9: verification under hostile settings, and the scheduling bug it found
Verifier: `backend/scripts/verify-against-sim.py <sim-url> <db>` re-reads the sim over HTTP and
checks, independently of our code: model vs sim (missing / extra / version / attributes),
edges vs attributes, findings re-derived from raw attributes vs open findings, one opened and
at most one resolved event per finding, all webhooks processed, no stuck scans, empty DLQ.

Hostile run: seed 7, 20% 5xx, 50% duplicate and 50% reordered webhooks, 5 rps, 400 ms latency,
snapshots on, 20 s timeline steps.

**Bug found:** the first hostile run had ONE scan in 6 minutes. pg-boss's cron sends through an
internal queue (`__pgboss__send-it`) created inside `boss.start()` with errors swallowed; when
api/worker/findings-log start together that creation can lose a deadlock, and then no scheduled
job is ever sent, silently. Fix: no pg-boss cron. Each worker ticks every 15 s and sends the
rescan with singletonKey + singletonSeconds = interval: pg-boss's unique index allows one job per
window across all workers. Regression test: three processes start together on an empty DB, two
workers request the rescan, exactly one job exists.

**After the fix:** 7 scans in ~6 min (one per minute), model identical to the sim (0 missing,
0 extra, 0 version or attribute mismatches), 130/130 expected findings open and nothing else,
every finding with exactly one opened (and one resolved where fixed) event. ALL CHECKS PASSED.
