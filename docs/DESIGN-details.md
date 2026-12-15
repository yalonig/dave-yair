# Design note: the details

The short version is [DESIGN.md](DESIGN.md). This file has what's behind it: the exact rules, the
AWS behaviour I followed, the numbers, how I tested it, and every bug I found. My working notes from
while I built it are in [decisions.md](decisions.md); the early parts are out of date, and this
file is the current one.

## The queue

What happens to each kind of duplicate:

| Duplicate of... | Caught by |
|---|---|
| a webhook delivery | the event id is a primary key; a repeat only bumps a `deliveries` counter |
| a change (two events with the same version, or a scan and an event) | the version check: the same version changes nothing |
| a job run twice (after a crash) | each handler checks first: event already applied, part already finished, scan already closed |
| a finding | a unique index allows one open finding per (kind, resource); the event is published in the same transaction |

**When a worker dies mid-scan.** pg-boss can't tell a dead worker from a slow one until the job
times out, which I set to 15 minutes. So each running scan part also writes a heartbeat every 10
seconds. A part silent for 60 seconds is marked failed; the scan closes as partial, so it deletes
nothing, and a recovery scan starts. If the "dead" worker was only stuck and finishes later, its
result is ignored. Measured with `kill -9`: the next scan started 63 seconds after the kill.

**Two queues hold at most one waiting job:** findings checks and scan starts. A burst of changes
becomes one findings check, and a change made during a check is picked up by the next one.

**Why each change asks for its findings check twice.** The request inside the transaction survives
a crash. But if a check is already waiting, that request is dropped; and if the waiting check
starts before the change commits, it runs without the change and nothing is left waiting. So after
the commit, the change asks again. One of the two always lands on a check that starts after the
commit. A test reproduces the race with real pg-boss.

**Batches.** pg-boss waits until half a second has passed between two fetches by the same poller.
With one job per fetch, four pollers capped the worker at about 8 events a second (400 events took
about 50 s). Event pollers now take up to 20 jobs per fetch: about 150 events a second in the
same test. Each job in a batch succeeds or fails on its own, so one bad event doesn't send its
batch round the retries.

The webhook receiver does one small transaction per request. Under 200 requests at once it answered
in about 0.3 s (the simulator allows 2 s).

## The version check

[`write-decision.ts`](../backend/src/modules/inventory-store/write-decision.ts). Every write, from a
scan page or an event, goes through it, under a lock on that one resource so two writers can't race:

| We have | What arrives | Result |
|---|---|---|
| nothing | anything | create |
| nothing, never seen | an event from before the last complete scan that read its part | ignored: that scan shows it was already gone |
| version v | newer / same / older | update / nothing / ignored |
| deleted by an event at v | v or older | stays deleted |
| deleted because a complete scan (started at S) didn't return it | a scan page, or a resource fetched now | back: the scan was wrong |
| the same | an event that happened after S | back |
| the same | an event that happened before S | stays deleted: it only shows the resource existed before the scan |
| anything | a deletion at version d | deleted if d is newer; for a resource never seen, a deleted row is kept so a late create can't bring it back |

## Scans and events

**What a scan reads.** Every type in the registry, in every region in `INVENTORY_REGIONS`; global
types once. Only the documented API is used. A type not every account has is marked `optional` in
the registry (snapshots). If the API rejects it with a 400, that part is recorded as `not-offered`:
it doesn't make the scan partial, and nothing of that type is deleted. A 400 for any other type is
a real failure.

**The request limiter.** At most 4 requests at once and 8 per second, shared by every part of a
scan. A 429 pauses every request for its `Retry-After`. Server errors, timeouts and cut-off
responses are retried with a random, growing delay. A 403 is never retried. A rejected page cursor
restarts that part from the beginning, once.

**Events that only say "changed"** (`iam.policy.attached`, `s3.bucket.policy.changed`, or any type
I've never seen): the worker fetches the resource and applies it like any other write.
- If the fetch gets a 403, the event still counts as "heard about it", so the resource is protected
  from deletion: it exists, we just can't read it.
- If the fetch gets a 404, the event is recorded but doesn't count: the resource is gone, and the
  next complete scan (or its deletion event) should remove it.

**Deletions from a complete scan.** A resource is deleted if the scan didn't return it and no event
about it was applied since the scan started. "Applied" is the latest possible moment, so it
protects the most. This is checked twice: once to pick candidates, and again under the resource's
lock at the moment of deletion, so an event landing during that window always wins. Only parts the
scan read are considered. S3 buckets are global but report a region, so they're matched by type.
Closing the scan and its deletions happen in one transaction.

**The limitation I kept.** One unreadable part stops all deletions until a scan is complete again.
With the default simulator settings the unreadable part moves at the last step and stays. So a
resource deleted with no event after the last complete scan stays in the model. This happened once
in testing, with a Lambda deleted 3 seconds after the last complete scan read it. Scanning every
minute (each scan here is ~40 requests, ~5 s) puts two or three complete scans in the window the
default timeline leaves.

## Findings

After every change (a scan closed, an event applied), one findings check runs every detector on a
single consistent snapshot of the account. It compares the result with the open findings:
newly found → open and publish `finding.opened`; open but no longer found → resolve and publish
`finding.resolved`; anything else → publish nothing. Nothing is checked until the first scan ends,
because a half-loaded account would open findings that the rest of the scan disproves.

**Missing or old data never opens or resolves anything:**
- A copy is **stale** when its part of the account became unreadable after we last read it. A
  finding on a stale resource is frozen. A resource an event sent us in full *after* access was
  lost is not stale, and is judged normally.
- A detector says **undetermined** when it lacks data, or when the data it depends on is stale: an
  instance whose subnet or route tables we never read or can't trust, a role whose attached policy
  we never read or can't trust. Undetermined findings are frozen too.

### Reading AWS the way AWS does

Each rule below has a test. None of them look at names or tags.

- **Public S3 bucket.** A policy statement that allows everyone (`"*"`, or "everyone except these"
  via `NotPrincipal`), unless a condition limits who can call. Following S3's own definition, a
  condition only limits callers when it uses a trusted key (source IP, VPC, account, organisation...)
  with a positive operator and fixed values. So these all stay public: `aws:SourceIp 0.0.0.0/0`, any
  IP range wider than /8 (IPv4) or /32 (IPv6), `vpc-*`, policy variables like `${aws:username}`,
  `NotIpAddress`, `...IfExists`, and `ForAllValues:` (all of these pass when the key is missing).
  `RestrictPublicBuckets` makes S3 ignore such statements. ACL grants to AllUsers or
  AuthenticatedUsers count too, unless `IgnorePublicAcls` is on. A Deny never makes a bucket public.
  `BlockPublicPolicy` only blocks *new* public policies, so it doesn't change the verdict.
- **Admin role.** Any attached (AWS or customer) or inline policy that, on every resource, allows
  every action; or `iam:*` (the role can attach any policy to itself, so it can make itself admin);
  or every action except a few, when IAM isn't among the exceptions (AWS's `PowerUserAccess`
  excludes `iam:*`, so it isn't admin). Unless an inline Deny of everything or a non-admin
  permissions boundary takes it away. The finding says which shape it was.
  Deny statements inside *attached* policies aren't evaluated yet. "What uses it" (instances through
  their instance profile, Lambdas through their role) is stored as evidence on the finding.
- **Public subnet.** The route table that governs the subnet (its own, or else the VPC's main
  table) has a working `0.0.0.0/0` or `::/0` route to an internet gateway. Not
  `MapPublicIpOnLaunch`, not NAT routes, not broken ("blackhole") routes. The simulator has an
  instance tagged `Tier: private` in a subnet with no table of its own, whose main table routes to
  the internet: it's flagged. A separate re-implementation agreed on all 121 flagged instances.
- **Attached to nothing.** Volumes with no live attachment; Elastic IPs with no association,
  instance or network interface. Names like `old-nat-eip` are ignored.

## A much larger account, in numbers

For one account growing from 2,000 to about 1,000,000 resources:

1. **Applying events** is first: about 150 a second per worker. More workers scale it, since
   events can be applied in any order. A burst beyond that waits in the queue, safely.
2. **Findings checks** take 0.1–0.4 s here. At a million resources, each would take seconds of CPU
   and a few GB, on every event. Fix: each detector declares the types it reads, and a change
   re-checks only what can depend on it, through the links. A slow full check catches anything missed.
3. **Full scans**: a million resources at 100 per page is about 10,000 requests, ~17 minutes at 10
   per second. Fix: events for freshness, different scan rates per type (IAM rarely changes,
   instances often), per-part deletion, and a request budget per account.
4. **Writes** go one row at a time, each with its own lock. Fix: one `INSERT ... ON CONFLICT ... WHERE
   newer version` per page; update relationships by difference instead of rewriting them.
5. **The queue in Postgres** is fine for thousands of jobs a minute. At much more, job churn and
   database cleanup become the bottleneck. Fix: keep the outbox in Postgres and pass jobs on to SQS
   or Kafka, split by account so one busy account can't slow the rest.
6. **`received_events` grows forever.** Duplicates only need to be caught within the sender's retry
   window (here ~30 s of retries plus up to 2 minutes of reordering), so a day of history is plenty.

Many accounts rather than one big one: the model already stores `account_id`. Scans, checks and
rate limits would become per account, and the tables split by account.

## A real customer account, in detail

**What `ReadOnlyAccess` reads** (AWS's current version, v193, December 2026): file contents
(`s3:Get*`), table rows (`dynamodb:Get*`, `Query`, `Scan`), parameter values (`ssm:Get*`), log
contents (`logs:Get*`), Lambda code links (`lambda:Get*`), container images (`ecr:Get*`), source
code (`codecommit:Get*`), query results (`athena:GetQueryResults`), database logs (`rds:Download*`),
encrypted Windows passwords (`ec2:Get*`). Secrets Manager values aren't included. `sqs:Receive*`
hides a message from its real consumer for a while. So a breach of dave.io's scanner would be a
breach of every customer's data.

**My replacement** ([`infra/scanner-role.yaml`](../infra/scanner-role.yaml); the original is kept
to compare): `SecurityAudit`, AWS's policy for tools that audit configuration, plus the exact reads
this product makes, and an explicit Deny on data reads and reads with side effects. `SecurityAudit`
itself (v96, December 2026) also grants reads whose answers often hold secrets, so those are
denied too: EC2 user data (`ec2:DescribeInstanceAttribute`, `ec2:DescribeLaunchTemplateVersions`),
container environment variables (`ecs:DescribeTaskDefinition`), CloudFormation templates
(`cloudformation:GetTemplate`), and the settings of CodeBuild, Batch, App Runner, Elastic Beanstalk,
Step Functions and Data Pipeline. Lambda's environment variables can't be denied this way, because
the inventory needs `lambda:ListFunctions`, which returns them. It trusts one
scanner role instead of the whole dave.io account (`:root`); with `:root`, anyone in dave.io's
account allowed to assume roles could get in. The ExternalId is issued by dave.io (the template
already says so) and must now be a UUID, so a guessable value can't slip in.

## Adding things

- **A problem:** a file that implements `Detector`: a `kind`, `title`, `severity`, and a `detect`
  function that returns problems with their evidence, and "undetermined" where data is missing. Then
  one line in [`detectors/index.ts`](../backend/src/modules/findings/detectors/index.ts).
- **A resource type:** one registry entry, with its scope, how to read its links, and `optional` if
  not every account has it. Events for a type that isn't registered are recorded as `unsupported`
  and not retried.

## Watching it run

Every log line that is about a scan, event or finding carries its `scanJobId`, `eventId` or
`findingId`. Each finding event carries its `cause`, so a finding can be traced back through all
three processes. `/metrics` is read from the database when scraped. Worth an alert:

| Alert | Means |
|---|---|
| `scan_last_finished_age_seconds > 300` | scans have stopped (bug 1 below would have paged within 5 minutes) |
| `scan_last_complete_age_seconds > 1800` | no deletions, because a part stays unreadable (the limitation above) |
| `scan_last_unreadable_parts > 0` for 30 minutes | the customer reduced our access |
| `increase(dead_letters[10m]) > 0` | jobs failing every retry |
| `queue_jobs{state="created"}` growing | workers falling behind |
| `webhook_events{outcome="pending"}` growing | the worker is down while the api keeps accepting |

Not done: the retry and 429 counts are logged but not exported, and there's no tracing.

**Replaying dead letters.** Once the cause is fixed:
`docker compose exec worker node dist/main-replay-dead-letters.js` (add `--queue inventory-event`,
`--id 12` or `--dry-run`). Each job goes back to its own queue and is marked replayed in the same
transaction, so nothing is replayed twice.

## How it was checked

- **235 tests**, run on every push by GitHub Actions together with a type check and ESLint. Unit tests: retries on a fake clock, the version check, every detector rule,
  signatures. Integration tests on real Postgres and pg-boss: scans with unreadable, failing and
  not-offered parts; every deletion rule; events delivered twice in random order; writers and
  findings checks at the same time; dead letters; processes starting together; a worker dying
  mid-scan. The webhook over real HTTP (202, 200, 401, 400, and the signature over the exact bytes).
  A real pg-boss race between a change and a findings check, and a burst of 400 events. Code,
  compose and README checked to agree on every setting. And two tests against the real simulator.
- **My own random scenarios** ([`fuzz.db.test.ts`](../backend/test/integration/fuzz.db.test.ts)),
  separate from the simulator's. A random account changes at random. Webhooks are lost, sent twice,
  reordered, and some held until after the last scan. Some deletions send no event. Parts of the
  account become unreadable and readable again. Some changes happen in the middle of a scan.
  After every step I check: nothing marked deleted still exists; versions never go backwards or
  ahead of the account; at the same version our copy is identical; a delivered deletion event has
  deleted. At the end: the model equals the account, the open findings equal what the detectors find
  on the true account, and each problem's events go opened, resolved, opened... in turn.
  300 scenarios pass. To check it can fail, I planted bugs one at a time. It catches an old event
  overwriting new data, an ignored deletion event, deletions despite a recent event, and bugs 11
  and 16 below. It can't judge detector rules, because its expected answer comes from the same
  detectors; unit tests cover those.
- **Full runs against the simulator**, through its whole timeline, checked with
  `verify-against-sim.py`:
  - default settings (snapshots not offered, still skipped cleanly);
  - seed 7 with 20% server errors, half the webhooks sent twice and half reordered, half the rate
    limit, double the latency, snapshots on;
  - seed 1;
  - seed 2026 with 10% errors and 30% duplicates and reordering;
  - seed 99 with 30% errors, 70% duplicates and reordering, 4 requests per second and 600 ms delay
    (every scan partial).

  Every run: the database matched the simulator exactly (no missing, extra or different resources),
  every expected finding was open and nothing else, one `opened` (and at most one `resolved`) event
  per finding, every webhook handled, no stuck scans, no dead letters.

## Bugs I found, and fixed

Each has a test that fails without the fix.

**While building:**

1. **Scheduled scans stopped silently.** pg-boss's scheduler depends on an internal queue it creates
   at startup, and hides errors from that step. When all three processes start together, that step
   can fail, and no scheduled scan ever runs again. Seen as one scan in six minutes. Now each worker
   checks every 15 s and asks for "this minute's scan", which pg-boss allows exactly once.
2. **Startup deadlock** when three processes created the queues at once. Now one at a time, with a lock.
3. **A finding could resolve when its part of the account became unreadable**, because the old copy
   looked fixed. Findings on stale data are now frozen (narrowed later, see 10).
4. **Two findings checks at once conflicted**, because the snapshot was taken before waiting for the
   lock. The lock is now taken first.
5. **S3 buckets were never deleted by scans**: they're global but report a region.
6. **Large ids came back as text** from the database driver.
7. **The findings log lagged a minute** behind a burst. It now reads in batches (under 1 s).

**From the first review:**

8. **Bucket conditions were judged by their key, not their value.** `aws:SourceIp: 0.0.0.0/0` counted
   as private. Values, operators and IP range sizes are now checked.
9. **A 404 when fetching an event's resource counted as activity**, which delayed deleting it.
10. **The freeze was too wide**: it froze resources an event had since sent in full.

**From the second, independent review:**

11. **A late webhook could bring back a resource a scan had deleted.** The same version arriving
    again counted as "the scan was wrong", even from a webhook, which only shows the past. Now an
    event can bring it back only if it happened after that scan started.
12. **A worker killed mid-scan blocked new scans for 15 minutes.** Now the heartbeat above: 63 s.
13. **The backend depended on an undocumented endpoint** to plan scans. If it failed with snapshots
    off, every scan became partial and nothing was ever deleted. Scans now use the registry, and a
    type the account doesn't offer is skipped.
14. **"Everyone except these" (`NotPrincipal`) and `ForAllValues:` conditions** counted as private.
15. **The freeze looked only at the finding's own resource**, not the route tables or policies it
    depends on.

**From my random scenarios and a final code review:**

16. **A ghost from a late "created" webhook.** A resource created and deleted (with no deletion
    event) between two scans, whose "created" webhook arrived after a complete scan, was created and
    stayed. It's the same problem as 11, for a resource we never stored. It showed up in 4 of 200
    scenarios. Now a complete scan that started after the event and read that part shows the
    resource was already gone. Only a complete scan counts, so a partial scan still proves nothing.
17. **The request limiter could run one request too many**, when a new request arrived just as a
    slot was freed. The slot now goes straight to the request that was waiting.

**From the third review:**

18. **A change could miss its findings check** (the race above). The next scan repaired it within
    a minute, but a code comment said it "can never" happen. Now asked for twice.
19. **Events were applied at about 8 a second.** Now in batches: about 150.
20. **Most settings in the README were ignored**, because compose didn't pass them to the backend.
    Now it passes all of them, and a test keeps code, compose and README in agreement.
21. **Every open finding was rewritten on every check**, because Postgres reorders JSON keys and
    the comparison didn't. Now compared without regard to key order.
22. **The proposed role still exposed secrets** through `SecurityAudit`'s own reads. Now denied.
23. **Admin detection missed `iam:*` and `NotAction` shapes.**

Smaller, from the same review: webhooks over 100 KB were refused (now 1 MB, and compressed bodies
are refused, which avoids a known `body-parser` bug); dead letters couldn't be replayed (now they
can); no linter or CI (now both). `npm audit` reports high-severity advisories in `body-parser`,
`multer` and `zod`, fixed only by major upgrades (Nest 11 with Express 5, zod 4). `multer` handles
file uploads, which we don't have; `zod` and `body-parser` are bounded by the 1 MB limit and the
refusal of compressed bodies.

## How I worked, in more detail

- **With an AI assistant (Claude).** It drafted code, tests and docs. I chose the approach at each
  step (the options I weighed are in [decisions.md](decisions.md)), ran the Docker checks on my
  machine, and reviewed the results.
- **In phases**: compose and queue, inventory client, storage and the version check, scans,
  deletions, events, findings, the findings log, then hardening and these notes. Each phase ended
  with tests and a run against the simulator.
- **Reviewed three times, and fuzzed**: bugs 8 to 23 above.
- **History**: the first commit is the first complete version. Later commits show each change as it
  happened. I didn't rewrite the history to look more gradual.
- **The simulator's code.** Its own Dockerfile base64-decodes `inventory-sim/sim.dat` into its
  source; I read it without changing anything. That's how I found the undocumented `/v1/catalog`,
  `/v1/events` and `/admin/*` endpoints, the snapshot type behind `SIM_ENABLE_SNAPSHOTS`, and the
  moving unreadable part. The backend uses none of those endpoints, only the documented list and get
  calls. `/v1/catalog` and `/admin/*` are used only by the tests and the checking script, as the
  answer key. The detectors follow AWS's documentation, not the simulator's scenarios, and were
  checked with seeds and settings I never tuned for.

Sources for the AWS statements: [ReadOnlyAccess](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/ReadOnlyAccess.html),
[SecurityAudit](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/SecurityAudit.html),
[S3: the meaning of "public"](https://docs.aws.amazon.com/AmazonS3/latest/userguide/access-control-block-public-access.html),
[External IDs for third-party access](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_roles_common-scenarios_third-party.html),
[SEC03-BP09](https://docs.aws.amazon.com/wellarchitected/latest/security-pillar/sec_permissions_share_securely_third_party.html).
