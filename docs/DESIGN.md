# Design note

The brief's seven questions, answered briefly. The details behind each answer (rule tables, the AWS
traps, scale numbers, every bug found and how it was verified) are in
[DESIGN-details.md](DESIGN-details.md). How to run and inspect it: [README](../README.md).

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

## 1. The queue, and the delivery guarantees I rely on

**pg-boss, in the same Postgres as the data.** A job is a row, so it is enqueued *inside* the
transaction that makes the change it reports: recording a webhook and queueing its work, closing a
scan and its deletions, writing a finding and publishing its event. Each pair commits together or
not at all. That is a transactional outbox with no relay, and no "saved but never sent" gap.

**I rely on at-least-once delivery and nothing more.** Failed jobs are retried with backoff, then
moved to a per-queue dead-letter queue, recorded in `dead_letters` and logged. Correctness comes
from idempotency: a redelivered webhook is caught by its event id, a repeated change by the version
rule, a redelivered job by checking state first, a repeated finding by a unique index on open
findings. Order is not relied on either: the version rule makes the result the same in any order.
A worker that dies mid-scan is detected by a heartbeat within a minute; its scan closes as partial
and a recovery scan starts.

## 2. The storage model, and why it fits

**Postgres only.** `resources` holds one row per ARN, fed by scans and events alike, with its version
and AWS-shaped attributes; a deleted resource stays as a tombstone so a late event cannot revive it.
`relationships` holds the edges read from attributes (instance → subnet, role → policy, ...).
`scan_jobs` / `scan_job_parts` record every scan and every (type, region) slice with its outcome.
`received_events`, `findings` and `dead_letters` record what happened and why.

It fits because the hard requirements are transactional: a version-checked write, and atomicity with
the queue. The graph questions are shallow (at most three hops) over an account that fits in memory,
so findings load one consistent snapshot and walk it in code. The starter included Neo4j; I removed
it, since a second store would have to be kept consistent with the first. A graph database would pay
off for open-ended "what can reach what" questions across accounts.

## 3. How scans and events reconcile

- **Scans** list every type in our registry, in every configured region, using only the documented
  API. All slices share one request limiter; 5xx and timeouts are retried, a 429 pauses everything
  for its `Retry-After`, a 403 marks the slice unreadable. A type an account does not offer
  (snapshots, behind a setting) is rejected by the API and skipped, without making the scan partial.
- **Duplicates and ordering**: every write goes through one version rule under a per-ARN lock. Newer
  wins, equal is a no-op, older is ignored. Events that only say "changed" are fetched.
- **Deletions**: a deletion event deletes at its version. A **complete** scan deletes what it did not
  return, unless an event about it was applied since the scan started. A **partial** scan deletes
  nothing. A delayed event cannot bring back, or create, what a later complete scan found gone.
- **Partial scans and findings**: a finding that rests on data we can no longer read (its own
  resource, or one its verdict depends on) is frozen: neither opened nor resolved on stale data.

**Known limitation, kept because the brief states the rule:** one unreadable slice blocks deletions
everywhere. A per-slice rule would be just as safe (see the feedback below).

## 4. What would break first on a much larger account

1. **Findings evaluation** reloads the whole account on every change. Fix: re-evaluate only what a
   change can affect, through the edges, with a slow full sweep as a safety net.
2. **Full rescans**: a million resources is ~10,000 requests, longer than the interval. Fix: events
   for freshness, per-type cadences, per-slice reconciliation, a per-account request budget.
3. **The write path** upserts row by row. Fix: one set-based upsert per page with the version rule in SQL.
4. **Postgres as the queue** at sustained high volume. Fix: keep the outbox, relay it to SQS or Kafka.
5. **`received_events` grows forever.** Dedupe only needs a window past the sender's retries: a day.

## 5. Connecting to a real customer account

**`ReadOnlyAccess` is read-only, but not configuration-only.** It cannot change anything, yet it reads
customer *data*: S3 objects, DynamoDB items, SSM parameters, log contents, Lambda code, container
images. `sqs:Receive*` even has a side effect (it hides messages from their real consumer). AWS also
changes the policy over time, so the customer's grant changes without anyone re-approving it.

**What I would change** ([`infra/scanner-role.yaml`](../infra/scanner-role.yaml)): `SecurityAudit` plus
the exact configuration reads this product needs, with an explicit `Deny` on data reads (a Deny also
beats anything AWS adds later); trust only dave.io's scanner role, not the whole account (`:root`);
require the ExternalId to be a UUID. It is not a secret, despite the template's wording; its job is to
prevent confused-deputy use. Remaining exposure: Lambda environment variables come with
`ListFunctions` and often hold secrets, so they should be dropped at ingestion.

## 6. Adding a new kind of problem, and a new resource type

- **A new problem**: one file with a `detect(model)` function, plus one line in `detectors/index.ts`.
  Opening, resolving, publishing, freezing and logging are the engine's job.
  Example: [`public-ebs-snapshot.ts`](../backend/src/modules/findings/detectors/public-ebs-snapshot.ts),
  about 20 lines.
- **A new resource type**: one entry in [`registry.ts`](../backend/src/modules/resource-types/registry.ts)
  (type, scope, how to read its relationships, and `optional` if not every account has it). Scans
  and events pick it up with no other change. Example: `ec2:snapshot`, whose own event type needed no
  code at all.

## 7. What I would build next, with another week

1. Per-slice reconciliation behind a flag, and incremental findings evaluation.
2. **A confidence level on each resource's existence**, so a resource the scans keep missing is
   visible without breaking the brief's rule (flagging is not deleting). It would be `present`;
   `possibly-deleted` when a scan read its **own** slice and did not find it but the scan was partial,
   with a counter of consecutive misses; or `unknown` when its own slice was the unreadable one. A
   sighting resets it; a complete scan or a deletion event deletes it as today.
3. A real-AWS client (assume role with ExternalId) and CloudTrail/EventBridge as the event source.
4. Set-based upserts; tables partitioned by account; per-account budgets.
5. Deeper IAM evaluation (Deny in attached policies, `NotAction`, SCPs), or IAM Access Analyzer.
6. Exported client metrics, OpenTelemetry tracing, a replay command for dead letters.

## What the brief got wrong, or could ask better

1. **"If any part of a scan failed, delete nothing"** is stricter than needed: a resource never moves
   between slices, so a slice read successfully proves absence for its own resources. With the sim's
   moving denial, the whole-scan rule can block deletions indefinitely. I implemented it as written.
2. **"Heard about since the scan started"** doesn't say when: occurred, received or applied? I used
   applied, the most protective.
3. **Global resources carry a region** (S3 buckets), which silently breaks region-based reconciliation.
4. **Webhooks didn't reach a backend in compose** out of the box; `SIM_WEBHOOK_URL` is fixed here.
5. **Undocumented behaviour**: the sim has an `ec2:snapshot` type, its own event type and extra
   endpoints the README doesn't mention. Saying "types may be added" would make extensibility a
   stated requirement rather than a trap.
6. **A sim restart resets versions to 1**, which no real account does.
7. **"Admin access" is undefined** (only `AdministratorAccess`? any `*` on `*`? boundaries?). I chose
   effective `*` on `*` from any source, cancelled by a Deny or a non-admin boundary.
8. **The role template** calls the ExternalId a credential, and doesn't show that `ReadOnlyAccess`
   reads customer data.
9. **Logs as the review medium**: `docker compose logs` loses a recreated container's logs; the
   database is the durable record.

## How I worked

I built this with an AI assistant (Claude), openly, as the brief allows: it drafted code, tests and
docs; I made the decisions at each step, ran the Docker checks, and can explain any part. I worked in
phases, each ending in tests and a run against the simulator. Two independent reviews found bugs,
all fixed with tests that fail without the fix; they are listed in the details file.

I also read the simulator's code. Its own Dockerfile decodes `sim.dat` (base64) into its source; I
read it without changing anything. The backend does not depend on anything I found there: it uses
only the documented API. The extra endpoints appear only in tests and the verification script, as an
answer key. The detectors follow AWS's documented rules, and were verified with a different seed and
harsher settings than the default.

**Verification**: 194 tests (unit, integration against real Postgres and pg-boss, HTTP, and against
the real simulator); our own random scenarios, independent of the simulator's (300 run, with bugs
planted to prove they catch them); a `kill -9` crash test; and an end-to-end verifier run through the
whole timeline with five different seeds and settings. The final model matched the simulator exactly
each time, with every expected finding and exactly one event per opening and resolution.
