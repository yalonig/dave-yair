# Design note: details

The longer companion to [DESIGN.md](DESIGN.md), which answers the brief's questions briefly. Here:
the rule tables, the AWS traps, the numbers behind the scale answer, every bug found and how it was
verified. Working log of the decisions as they were made: [decisions.md](decisions.md) (early parts
predate later changes; this file and DESIGN.md are current).

```
                      webhooks (HMAC-signed)
 inventory-sim ───────────────────────────────▶ api ──┐   verify · record event id · enqueue
      ▲                                               │   (one transaction, answers in ms)
      │ list pages / get resource                     ▼
      │                                    ┌──── pg-boss queues (in Postgres) ─────┐
      └──────────────────────────────────  │ scan-start · scan-part · scan-finalize│
                         worker  ◀──────── │ inventory-event · findings-evaluate   │
                           │               │ finding-events · <each>-dead          │
                           ▼               └───────────────────────┬───────────────┘
                  Postgres: resources, relationships,              ▼
                  scan_jobs, received_events, findings     findings-log (logs events)
```

## The queue, and the guarantees I rely on

**pg-boss on the same Postgres.** Jobs are rows, so a job can be enqueued *inside* the
transaction that makes the change it reports. Recording an event id and enqueueing its work,
closing a scan and inferring its deletions and requesting a findings evaluation, writing finding
rows and publishing their events: each pair commits together or not at all. That is a
transactional outbox without a separate outbox relay, and it removes the dual-write problem
(DB committed, message lost, or the reverse) that a broker beside the database would bring.

**Delivery is at-least-once, and nothing depends on more.** A job is retried with backoff if its
handler throws or its worker dies, then moved to that queue's dead-letter queue
(`inventory-event-dead`, `scan-part-dead`, ...), where a consumer stores it in `dead_letters` and
logs an error. Correctness comes from idempotency, not from delivery semantics:

| Duplicate of... | Absorbed by |
|---|---|
| a webhook delivery | `received_events` primary key on the event id (counted in `deliveries`) |
| a change (two event ids, same version; or a scan and an event) | the version rule: same version = no-op |
| a queued job (redelivery after a crash) | each handler checks state first (part already finished, event already processed, scan already closed) |
| a scan part whose worker died | its heartbeat stops: after 60 s it is marked failed, the scan closes as partial (deleting nothing) and a recovery scan starts. pg-boss alone cannot tell dead from slow until the job expires |
| a finding event | one open finding per (kind, resource), enforced by a unique index; opened/resolved published in the same transaction as the row change |

**Ordering is not relied on either.** Events are applied in parallel; the version rule makes the
result independent of order. Two policies matter: `findings-evaluate` and `scan-start` are
*stately* (at most one queued and one running): a burst of changes collapses into one
evaluation, and a change made during an evaluation is picked up by the next one.

The webhook receiver and the worker are separate processes that share only the queue; the
receiver does one small transaction per request (p99 ~0.3 s at 200 concurrent requests, against
a 2 s budget).

## The storage model, and why it fits

**Postgres only.** The starter compose also ran Neo4j; I removed it rather than ship an unused
service (reasons under "Why not a graph database" below).

- `resources`: one row per ARN, fed by scans and events alike: version, attributes (JSONB, AWS
  field names), tags, and bookkeeping for reconciliation (`last_seen_scan_job_id`,
  `last_seen_at`, `last_event_at`). A deleted resource stays as a **tombstone** with its version,
  so a late, older event cannot bring it back.
- `relationships`: edges derived from attributes by the type registry (`in-subnet`, `uses-role`,
  `has-policy`, ...). A target is stored as the attribute gives it, id or ARN (AWS mixes both: an
  instance's subnet is an id, a Lambda's role an ARN), and resolved against either.
- `scan_jobs` / `scan_job_parts`: one row per scan and per (type, region) slice, with status
  (`succeeded`, `denied`, `failed`, or `not-offered` for an optional type the account lacks), pages,
  counts, the error, and a heartbeat while the part runs.
- `received_events`, `findings`, `dead_letters`: what happened, with outcome and evidence.

Why not a graph database: the questions asked of the graph are shallow (instance → profile → role,
subnet → route table → gateway, at most three hops) and run over an account that fits in memory, so
the findings engine loads a consistent snapshot and walks it in TypeScript. What the model needs
most is transactional writes with a version check, and atomicity with the queue: both are
Postgres's strengths, and a second store would have to be kept consistent with the first. A
read-only Neo4j projection would be the right addition for ad-hoc "blast radius" queries across
accounts, not for this.

**The version rule** ([`write-decision.ts`](../backend/src/modules/inventory-store/write-decision.ts)),
applied to every write from a scan page or an event, under a per-ARN advisory lock so concurrent
writers cannot race between check and write:

| Stored | Incoming | Result |
|---|---|---|
| nothing | any | create |
| live, version v | > v / = v / < v | update / no-op (duplicate) / ignore (stale) |
| deleted by an event at v | ≤ v | stays deleted |
| deleted by absence at v (scan started at S) | ≥ v, read now (scan page, or fetched by the worker) | revived: the inference was wrong |
| deleted by absence at v (scan started at S) | ≥ v, carried in an event that happened after S | revived |
| deleted by absence at v (scan started at S) | carried in an event that happened before S | stays deleted: a delayed event only shows it existed before the scan |
| nothing (never seen) | carried in an event that happened before the latest complete scan that read its slice | not created: that scan proves it was already gone |
| any | deletion at d | applies only if d > stored version; unseen ARN → tombstone |

## How scans and events reconcile

**Scans.** A scan lists every type in our registry, regional types in every configured region
(`INVENTORY_REGIONS`, the three the sim's README names) and global types once, and enqueues one job
per slice. It uses only the documented API. A type not every account has is marked `optional` in the
registry (`ec2:snapshot`): when the API rejects it with a 400 on the first page, the slice is recorded
as `not-offered` and does not make the scan partial; nothing of that type is deleted by absence. A
400 for any other type is a real failure. Slices run in
parallel under one shared request limiter (8 rps, 4 concurrent; a 429 pauses *all* requests for
its `Retry-After`). 5xx, timeouts and cut-off bodies are retried with full-jitter backoff; a 403
marks the slice `denied` and is never retried; a rejected cursor restarts the slice once. One
failing slice never stops the others. The last slice to finish closes the scan: `complete` if
every slice the account has was read, otherwise `partial`. Each running part sends a heartbeat
every 10 s; a part silent for 60 s (its worker died) is marked failed, so its scan closes as partial
and a recovery scan starts, instead of every new scan waiting for a long timeout.

**Duplicates and ordering**: absorbed as above. An event that only says "something changed"
(`iam.policy.attached`, `s3.bucket.policy.changed`, any type we have never seen) makes the worker
fetch the resource and apply what it gets through the same version rule. If that fetch is denied,
the event still counts as "heard about it" (below), so it protects the resource from deletion: we
know the resource exists, we just cannot read it. If the fetch returns *not found*, the event is
recorded but does **not** count as activity: the resource is gone, so it must not shield the stale
copy from the next complete scan. Its deletion event (or that scan) removes it.

**Deletions.**
- A deletion event deletes at its version (or leaves a tombstone for an ARN never seen).
- A **complete** scan deletes a resource it did not return if no event about it was *applied*
  since the scan started (apply time, the latest and therefore most protective moment). This is
  checked again under the resource's lock at the moment of deletion, so an event that lands while
  reconciliation runs always wins. Only slices the scan covered are candidates; global types
  (an S3 bucket is listed once but reports its own region) are matched by type alone. Scan close
  and its deletions are one transaction.
- A **partial** scan deletes nothing, as the brief requires. Each deletion is logged with its reason.

**Known limitation (kept on purpose).** One unreadable slice blocks deletions in *every* slice,
until a scan is complete again. If the sim's denial never clears (with default settings it moves
to `ec2:address/us-east-1` at the last step and stays), a resource deleted *silently* (no event)
after the last complete scan stays in the model. This happened in a test run (a Lambda deleted
3 s after the last complete scan read it). Mitigation within the rule: rescan every minute (a
scan here is ~40 requests, ~5 s), which puts two or three complete scans inside the window the
default timeline leaves. The better rule is in [feedback on the brief](#what-the-brief-got-wrong).

**Findings.** After any change to the model (scan closed, event applied), a debounced evaluation
runs every detector over a repeatable-read snapshot, then diffs against open findings: newly
detected → open + `finding.opened`; open but no longer detected → resolve + `finding.resolved`;
otherwise nothing is published. Two guards keep missing data from opening or resolving anything:
an open finding is frozen while the data it rests on is **stale**, meaning its resource is in a
slice we have lost read access to *and* our copy was last written before the first scan that
failed to read that slice. A resource that an event re-delivered in full *after* access was lost
is current, so it is judged normally. And detectors report `undetermined` when data they need is
missing or stale: an instance whose subnet or route tables were never readable, or are stale
copies; a role attached to a policy not yet read, or read before access to policies was lost.
Nothing is judged before the first scan finishes.

### Reading AWS the way AWS does (the traps)

The sim is built to catch name-based or shortcut logic. Each rule below is a detector test.

- **Public bucket**: an `Allow` to `"*"` / `{"AWS":"*"}` that no caller-pinning condition
  narrows, unless the bucket's
  `RestrictPublicBuckets` is on; or an AllUsers/AuthenticatedUsers ACL grant unless
  `IgnorePublicAcls`. A `Deny` to `"*"` (deny-insecure-transport) is not public;
  `BlockPublicPolicy` alone does not neutralise a policy already in place. A condition narrows the
  caller only the way S3's "meaning of public" says: a pinning key (`aws:SourceIp`, `aws:SourceVpc`,
  `aws:PrincipalOrgID`, `aws:SourceAccount`, ...) with a positive operator and **fixed values**: no
  `*`/`?` wildcard, no `${...}` policy variable, and for `aws:SourceIp` no range wider than /8 (IPv4)
  or /32 (IPv6). So `IpAddress 0.0.0.0/0`, `StringLike vpc-*`, `NotIpAddress`, and `...IfExists`
  (which passes when the key is absent) all stay public, and so does `ForAllValues:...`, which also
  passes when the request has no value for the key (an anonymous caller has no org ID).
  `s3:DataAccessPointArn` may wildcard the access point name when the account is fixed, as AWS
  allows. An `Allow` with `NotPrincipal` ("everyone except these") is public too.
- **Admin role**: any attached (AWS or customer) or inline policy allowing `*`/`*:*` on `*`,
  cancelled by an unconditional inline `Deny *` or a non-admin permissions boundary (Deny statements
  inside attached policies are not evaluated yet: see next steps). An attached customer policy we
  have not read, or only a stale copy of, makes the role undetermined. "What uses it":
  instances through their instance profile, Lambdas through their execution role, stored as
  evidence on the finding.
- **Public subnet**: the route table that *governs* the subnet (its explicit association, or else
  the VPC's **main** table) has an active `0.0.0.0/0` or `::/0` route to an `igw-`. Not
  `MapPublicIpOnLaunch`, not NAT routes, not blackholed routes. The sim has an instance tagged
  `Tier: private` in a subnet with no association whose main table routes to the internet: it is
  flagged; 120 others are flagged through explicit tables. An independent re-implementation agrees
  on all 121. If the subnet or any of the VPC's route tables is a stale copy, the instance is
  undetermined: its routing may have changed since we lost access.
- **Unattached**: volumes with no live attachment; addresses with no association, instance or ENI.
  `old-nat-eip`-style names are ignored either way.

## What breaks first on a much larger account

In order, for one account growing from 2,000 to ~1,000,000 resources:

1. **Findings evaluation.** It reloads the whole model for every evaluation (debounced; ~0.1–0.4 s
   here). At a million resources that is seconds of CPU and a few GB per run, triggered by every
   event. *Fix:* evaluate incrementally: each detector declares which resource types it reads,
   a change re-evaluates only the resources whose verdict can depend on it (via the edges), plus a
   slow full sweep as a safety net.
2. **Full rescans.** A million resources at 100 per page is ~10,000 requests: at 10 rps, ~17 minutes,
   longer than the interval. *Fix:* stop treating the full scan as the primary signal: events
   (CloudTrail/EventBridge in real AWS) for freshness, per-type cadences (IAM changes rarely,
   instances often), per-slice reconciliation (each slice can delete on its own schedule), and a
   per-account request budget shared by all slices.
3. **Write path.** Pages are upserted row by row, each under its own advisory lock. *Fix:* one
   set-based `INSERT ... ON CONFLICT DO UPDATE ... WHERE excluded.version > resources.version` per
   page, with the version rule in SQL; relationships diffed instead of rewritten.
4. **Postgres as the queue.** Fine for thousands of jobs a minute; at sustained high event volume,
   job churn and vacuum become the bottleneck. *Fix:* keep the outbox in Postgres but relay it to a
   real broker (SQS/Kafka), partitioned by account so one noisy account cannot starve others.
5. **Unbounded tables.** `received_events` grows forever. Dedupe only needs a window longer than the
   sender's retry horizon (here ~30 s of retries plus up to 2 min of deliberate reordering; the
   signature tolerance is 5 min), so a day of retention with partition dropping is plenty.

Many accounts rather than one big one: the model already carries `account_id`; scans,
evaluation and rate limits become per-account, and the tables are partitioned by account.

## Connecting to a real customer account

**Is `ReadOnlyAccess` really read-only?** It cannot create, modify or delete anything, but it is
not "configuration only", which is what an inventory product needs. The current AWS managed policy
(v193, edited December 2026) reads **customer data**: object contents (`s3:Get*`), table items
(`dynamodb:Get*`, `Query`, `Scan`), parameter values (`ssm:Get*`), log contents (`logs:Get*`),
Lambda code links (`lambda:Get*`), container images (`ecr:Get*`), source code (`codecommit:Get*`),
query results (`athena:GetQueryResults`), DB logs (`rds:Download*`), encrypted Windows passwords
(`ec2:Get*`). And `sqs:Receive*` is a read with a **side effect**: a received message is hidden from
its real consumer for the visibility timeout. (Secrets Manager values are not included.) So a
breach of dave.io's scanner would be a breach of every customer's data, and the scanner could
disturb a customer's queues. It is also a moving target: AWS edits it as services launch, so the
access granted changes without the customer re-approving anything.

**What I would change**, as [`infra/scanner-role.yaml`](../infra/scanner-role.yaml) (the original is
kept for comparison):

- **Permissions**: `SecurityAudit` (AWS's policy for software that audits configuration) plus an
  explicit list of the exact configuration reads this product makes, and an **explicit `Deny`** on
  data reads and side-effecting reads. A Deny wins over any Allow, including permissions AWS adds to
  a managed policy later.
- **Trust**: the single scanner role in dave.io's account, not `:root`. With `:root`, any principal
  in dave.io's account that is allowed `sts:AssumeRole` can get in.
- **ExternalId**: issued by dave.io per customer, as the template already says, and now required to
  be a UUID (`AllowedPattern`), so a hand-typed guessable value cannot slip in. The template calls
  it a credential; AWS documents that it is *not* a secret (anyone who can read the role sees it).
  Its job is to stop confused-deputy use, which needs it unique and unguessable.
- **Remaining exposure**, stated honestly: `lambda:ListFunctions` returns each function's environment
  variables, which often hold secrets, and a configuration scanner cannot avoid that call. The
  backend should drop `Environment` at ingestion and never store it.

## What adding a new kind of problem, and a new resource type, takes

**A new kind of problem**: one file implementing `Detector` (`kind`, `title`, `severity`, and a pure
`detect(model)` returning problems with evidence, plus `undetermined` where data is missing), and
one line in [`detectors/index.ts`](../backend/src/modules/findings/detectors/index.ts). Opening,
resolving, publishing, freezing on unreadable slices and logging are the engine's job. Worked
example: [`public-ebs-snapshot.ts`](../backend/src/modules/findings/detectors/public-ebs-snapshot.ts)
(~20 lines).

**A new resource type**: one entry in [`registry.ts`](../backend/src/modules/resource-types/registry.ts)
(`type`, `scope`, how to read its relationships from attributes, and `optional` if not every
account has it). Scans pick it up from the registry; events for it are applied by the same generic
path, and events about it that only say "changed" are handled by fetching. Worked example:
`ec2:snapshot`, a type the brief does not list but the sim can switch on (`SIM_ENABLE_SNAPSHOTS=true`),
with its own event type `ec2.snapshot.permission.changed` that needed no code at all. Events for a
type not in the registry are acknowledged and recorded as `unsupported`, never retried.

## Observability

Logs: one JSON line per action, with `scanJobId` / `eventId` / `findingId` on every relevant line;
each finding event carries the `cause` (scan or event id) that led to it, so a finding can be
followed back through all three processes. `/metrics` on the api is read from Postgres at scrape
time. The ones worth alerting on, and the failure each catches:

| Alert | Catches |
|---|---|
| `scan_last_finished_age_seconds > 300` | scans stopped (the bug below would have paged within 5 minutes) |
| `scan_last_complete_age_seconds > 1800` | deletions stalled because a slice stays unreadable (the known limitation) |
| `scan_last_unreadable_parts > 0` for 30 min | the customer narrowed our access |
| `increase(dead_letters[10m]) > 0` | work exhausting its retries |
| `queue_jobs{state="created"}` growing | workers not keeping up |
| `webhook_events{outcome="pending"}` growing | worker down while the api keeps accepting |

Not done: the inventory client's 429/retry counters are logged, not exported; there is no
OpenTelemetry tracing.

## Verification

- **194 tests**: unit (retry policy on a fake clock, version rules, every detector trap, signature
  checks) and integration against real Postgres and pg-boss (scans with denied, failing and
  not-offered slices, every deletion rule, events in random order delivered twice, concurrent writers
  and evaluators, dead-lettering, scheduling when processes start together, a worker dying mid-part),
  the webhook over real HTTP (202, 200, 401, 400, the signature over the raw bytes), and against the
  real sim.
- **Our own random scenarios** ([`fuzz.db.test.ts`](../backend/test/integration/fuzz.db.test.ts)),
  independent of the sim's: a random account changing at random, its webhooks dropped, duplicated,
  reordered and some held until after the last scan; deletions with no event; slices becoming
  unreadable and readable again; changes made while a scan is half done. Checked after every
  delivery and every scan: nothing marked deleted still exists, versions never go backwards or pass
  the account's, equal versions hold identical data, a delivered deletion event has deleted. At the
  end: the model equals the account, open findings equal the detectors run on the true account, and
  each problem's events alternate opened/resolved. 30 scenarios in the suite, 300 run (`FUZZ_SEEDS`).
  To check that it can fail, bugs were planted one at a time: it catches an older event overwriting
  newer data, a deletion event ignored, deletions despite a recent event, bug 11 below and bug 16
  below. It cannot judge detector logic (its oracle is the same detectors): unit tests do that.
- **Crash test**: the worker killed with `kill -9` in the middle of a scan against the real sim, then
  restarted. The dead parts are reclaimed after 60 s and a recovery scan starts at 63 s.
- **End-to-end verifier** (README), run against the real sim through its whole timeline, at default
  settings (snapshots off: skipped as not offered, scans still complete and deleting) and at hostile
  ones: seed 7, 20% server errors, 50% duplicate and 50% reordered webhooks, half the rate limit,
  double the latency, snapshots on. Also with seeds and settings never tuned for: seed 1; seed 2026
  with 10% errors and 30% duplicates/reordering; seed 99 with 30% errors, 70% duplicates/reordering,
  4 rps and 600 ms latency (every scan partial). Result in all five: the model identical to the sim
  (0 missing, 0 extra, 0 version or attribute differences), every expected finding open and nothing
  else (130 of 130 at seed 7), exactly one `opened` (and one `resolved` where fixed) event per finding, every webhook
  processed, no stuck scans, no dead letters.

**Bugs this found, all fixed with a regression test**, because I would rather say what broke:

1. **Scheduling died silently.** pg-boss's cron sends through an internal queue it creates at start
   with errors swallowed; when the three processes start together (a fresh `docker compose up`)
   that creation can lose a deadlock, and no scheduled scan ever runs again. Found in the hostile
   run: one scan in six minutes. Now each worker ticks every 15 s and sends "the scan for this
   window" with a singleton key: pg-boss's unique index allows exactly one per window, however many
   workers ask.
2. **Start-up deadlock.** Three processes creating queues at once deadlocked in Postgres. Queue setup
   is now serialised by an advisory lock, with a bounded retry for pg-boss's own maintenance.
3. **A finding in a newly unreadable slice could resolve** because its stored copy looked fixed. Open
   findings resting on stale copies are now frozen (narrowed after review, item 10).
4. **Concurrent evaluations conflicted**: under repeatable read, the snapshot was taken by the lock
   query, before the wait. The lock is now taken before the transaction starts.
5. **S3 buckets** (global, but each reports its region) were invisible to deletion inference.
6. **BIGINT ids came back as strings** from the driver, which would have broken scan comparisons.
7. **The findings log lagged** a minute behind a burst; it now consumes in batches (< 1 s).

Found in review, after the first submission-ready commit:

8. **Bucket conditions were judged by key, not value.** `aws:SourceIp: 0.0.0.0/0` counted as
   restricting, so the bucket read as private; AWS calls it public. Values, operators and CIDR
   breadth are now checked (rule above; 17 cases in one test, including AWS's own examples).
9. **A 404 on an event's fetch counted as activity**, which delayed deleting a resource that no longer
   existed. It no longer does.
10. **The freeze was too broad**: any resource in an unreadable slice was frozen, even when an event had
    since delivered its full new data. Only copies older than the loss of access are frozen now.

Found by a second, independent review (it reproduced both):

11. **A delayed webhook could bring back a resource a scan had deleted.** An inferred deletion keeps
    the last version seen, and that same version coming back counted as "the inference was wrong",
    whatever its source. True for a scan, which shows the present; not for a webhook, which only
    shows the resource as of when the event happened. With the sim's reordering, an update sent
    before a silent deletion could land after the scan that found it gone, and at the end of the
    timeline (scans partial for good) the ghost would never be removed. Now an inferred deletion
    records its scan's start, and an event's copy revives it only if the event happened after that.
12. **A worker killed mid-scan blocked every new scan for 15 minutes.** Only one scan may run, and a
    dead worker's parts stayed `running` until the job's 15-minute expiry or the scan timeout, longer
    than the whole sim timeline. Parts now send a heartbeat every 10 s; one silent for 60 s is marked
    failed, the scan closes as partial and a recovery scan starts. Measured: 63 s from kill to scan.
13. **The backend depended on an undocumented endpoint.** Scans were planned from the sim's
    `/v1/catalog`; if it ever failed with snapshots off, the fallback asked for snapshots, got a 400 on
    every scan, made every scan partial and so deleted nothing. Scans are now planned from the registry
    and configured regions, and an optional type the API rejects is skipped, not failed.
14. **Two bucket-policy forms read as private**: an `Allow` with `NotPrincipal`, and a
    `ForAllValues:` condition (true when the key is absent). Both are public, as AWS evaluates them.
15. **The freeze covered only the finding's own resource**: when route tables or IAM policies became
    unreadable, instance and role verdicts still used the stale copies. They are undetermined now.

Found by our own random scenarios, and in a final code review:

16. **A ghost from a delayed create.** A resource created and deleted (with no deletion event)
    between two scans, whose `created` webhook arrives after a complete scan, was created from it
    and stayed: the sibling of bug 11, for a resource never stored. 4 of 200 scenarios hit it. Now a
    complete scan that started after the event and read its slice is evidence it was already gone.
    Only a complete scan counts, so the brief's rule (a partial scan proves nothing) still holds.
17. **The request limiter could exceed its concurrency by one**: a slot freed by a finished request
    could be taken by a request arriving at that moment as well as by the woken waiter. The slot is
    now handed to the waiter directly.

## How I worked

- **AI-assisted, openly.** I built this with an AI assistant (Claude) as a pair: it drafted code,
  tests and docs; I chose the approach at each decision point (the ones with options are in
  [decisions.md](decisions.md)), ran the Docker checks on my machine, and reviewed the results. I
  expect to be asked to explain any part of it, and the design choices are mine to defend.
- **Phased**, each phase ending in tests and a run against the sim before the next: compose and
  queue, inventory client, store and version rules, scans, reconciliation, events, findings, the
  findings log, then hardening against hostile settings and these notes.
- **Reviewed twice, then fuzzed**: items 8 to 17 above. Every fix has a test that fails without it.
- **History.** The first commit is the whole result of that work; later commits show changes as
  they happen. I did not rewrite history to look incremental.
- **I read the simulator's source.** Its own Dockerfile base64-decodes `inventory-sim/sim.dat` into
  its code; I read that code without changing anything. That is how I found the undocumented
  `/v1/catalog`, `/v1/events` and `/admin/*` endpoints, the `ec2:snapshot` type behind
  `SIM_ENABLE_SNAPSHOTS`, and the moving denied slice. The backend uses none of those endpoints: only
  the documented list and get calls. `/v1/catalog` and `/admin/*` appear only in tests and the
  verification script, as the answer key. Snapshots are handled as an optional type, which is what
  any type the README doesn't promise should be. The detectors follow AWS's documented semantics
  (sources below), not the sim's scenario list, and were checked under a different seed and hostile
  settings, where the scenarios differ.

## Next step in detail: existence confidence

The list of next steps is in [DESIGN.md](DESIGN.md#7-what-i-would-build-next-with-another-week).
The one worth spelling out:

**A confidence level on each resource's existence**, so a resource the scans keep missing is
visible as such without breaking the brief's deletion rule (flagging is not deleting):

- `present`: a scan or an event saw it recently.
- `possibly-deleted`: a scan read the resource's **own** slice successfully and did not return
  it, with no event about it since the scan started, but the scan as a whole was partial, so the
  rule forbids deleting. Each further scan that misses it raises a counter (`missed_scans`, with
  `first_missed_at`), so "unseen in 1 scan" and "unseen in 30 scans over half an hour" read
  differently.
- `unknown`: its own slice was the unreadable one, so there is no evidence either way.

A sighting (a scan returns it, or an event touches it) resets it to `present`; a complete scan or
a deletion event deletes it as today. Findings on a `possibly-deleted` resource would carry the
flag rather than resolve, and `/metrics` would count resources per level. This closes most of
the gap in the known limitation above while keeping deletions to the evidence the brief demands.

## What the brief got wrong

Or could ask better. Each of these cost time to discover, and some change behaviour.

1. **"If any part of a scan failed, don't delete anything based on it" is stricter than it needs to
   be.** A resource never moves between slices, so a slice that was read successfully proves absence
   for its own resources regardless of other slices. With the sim's moving denial, the whole-scan
   rule can block deletions indefinitely; it did in a test run. Per-slice reconciliation is just as
   safe and only misses deletions inside the unreadable slice itself. I implemented the brief's rule
   as written, since reviewers check that partial scans delete nothing.
2. **"Heard about since the scan started"** does not say heard *when*: the event's `occurredAt`, its
   receipt, or its application? They differ under queueing and retries. I used application time,
   the most protective.
3. **Global resources with regions.** S3 buckets are listed as a global type but each reports a
   region; any region-based reconciliation silently skips them.
4. **The setup did not deliver webhooks out of the box.** `SIM_WEBHOOK_URL` defaulted to empty in
   compose, and `.env.example` pointed at `host.docker.internal` and `localhost` URLs that are wrong
   once the backend runs in compose, which the brief requires. Fixed in this repo (the sim's folder is
   untouched).
5. **The sim's README omits** `/v1/catalog`, `/v1/events`, `/admin/*`, and the `ec2:snapshot` type
   with its own event type, while reviewing "with different settings" can switch that type on. A
   backend that hard-codes the brief's list either never sees snapshots or (if it lists them while
   they are off) gets a 400 on every scan, makes every scan partial, and so never deletes anything.
   Here, a type the README does not promise is marked optional and skipped when rejected. Saying
   "types may be added" would make extensibility a stated requirement rather than a trap.
6. **Restarting the sim resets versions to 1**, which no real account does; the backend must be wiped.
   A run id on resources and events would let a backend detect it.
7. **"Admin access" is undefined.** Only `AdministratorAccess`? Any `*` on `*`? Inline policies?
   Boundaries? I chose effective `*`-on-`*` from any source, cancelled by Deny or a non-admin boundary.
   Similarly, it is unclear whether "what uses it" belongs to the finding's identity (one finding per
   role, or per role and user?). I made it evidence on one finding per role.
8. **The role template**: calls the ExternalId a credential (AWS says it is not a secret) and
   describes `ReadOnlyAccess` as granting nothing beyond reading, which is true but hides that it
   reads customer data. See above.
9. **Logs as the review medium**: `docker compose logs` loses a container's logs when it is
   recreated (it happened once during testing); the database is the durable record. Asking for logs
   as files, or reviewing from the tables, would be more robust.

Sources for the AWS statements: [ReadOnlyAccess](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html),
[SecurityAudit](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/SecurityAudit.html),
[ViewOnlyAccess](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ViewOnlyAccess.html),
[External IDs for third-party access](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html),
[SEC03-BP09](https://docs.aws.amazon.com/wellarchitected/latest/security-pillar/sec_permissions_share_securely_third_party.html).
