# Design note

My answers to the brief's seven questions. The full detail (rule tables, the AWS rules I followed,
numbers, every bug I found) is in [DESIGN-details.md](DESIGN-details.md).

```
                      webhooks (signed)
 inventory-sim ───────────────────────────────▶ api ──┐   check signature · save event id · queue it
      ▲                                               │
      │ list pages / get one resource                 ▼
      │                                    ┌──── queues (pg-boss, in Postgres) ────┐
      └──────────────────────────────────  │ scans · events · findings checks      │
                         worker  ◀──────── │ finding events · one dead-letter each │
                           │               └───────────────────────┬───────────────┘
                           ▼                                       ▼
                  Postgres: resources, relationships,      findings-log (logs them)
                  scans, events, findings
```

## 1. The queue, and the delivery guarantees I rely on

I use **pg-boss**, a queue that lives in the same Postgres as the data. Its jobs are rows in a
table, so I can add a job in the same transaction as the change it belongs to. Saving a webhook
and queueing its work happen together or not at all. So do closing a scan and its deletions, and
writing a finding and publishing its event. Nothing can be saved without its message, or sent
without being saved.

I rely on **at-least-once** delivery and nothing stronger. A job that fails is retried. After its
last retry it goes to a dead-letter queue, where it is recorded and logged. So every handler must
be safe to run twice:

- a webhook delivered twice is caught by its event id;
- the same change arriving twice is caught by the version check (below);
- a job run twice checks the state first (event already applied, scan already closed);
- a finding can't be opened twice: the database allows one open finding per problem.

I don't rely on order either. The version check gives the same result in any order.

Each change asks for a findings check twice: inside its transaction, so a crash can't lose the
request, and again after it commits, so a check that was already waiting can't start just before
the commit and miss it.

Event jobs are taken 20 at a time, each failing on its own: about 150 events a second, not 8.

If a worker dies in the middle of a scan, its heartbeat stops. About a minute later that scan is
closed as partial, and a new one starts.

## 2. The storage model, and why it fits

Everything is in **Postgres**:

- `resources`: one row per resource, from scans and events alike, with its version and its AWS
  attributes. A deleted resource keeps its row, marked deleted, so a late event can't bring it back.
- `relationships`: the links read from the attributes (instance → subnet, role → policy, ...).
- `scan_jobs` and `scan_job_parts`: every scan, and every type and region it read, with the result.
- `received_events`, `findings`, `dead_letters`: what arrived, what we found, what failed.

It fits because the hard part is the writes. Each write must check the version first, and must
commit together with its queue job. Postgres does both in one transaction. The questions I ask about
relationships are short (three steps at most, like instance → subnet → route table), so I load the
account into memory and follow the links in code. The starter included Neo4j; I removed it. A
second database would have to be kept in step with the first, and it only pays off for deep
"what can reach what" questions, which this doesn't need.

## 3. How scans and events reconcile

**Scans.** A scan reads every resource type in every region, using only the documented API. It
reads them in parallel, under one shared rate limit. Server errors and timeouts are retried. A 429
pauses every request for the time it asks. A 403 marks that part unreadable, and the rest goes on.
Snapshots are offered only by some accounts: if the API rejects them, that part is skipped and the
scan still counts as complete.

**Duplicates and order.** Every write goes through one version check, one resource at a time:
a newer version wins, the same version changes nothing, an older one is ignored. Some events only
say "this changed"; for those I fetch the resource.

**Deletions.**

- A deletion event deletes the resource.
- A **complete** scan deletes what it didn't return, unless we heard about it after the scan started.
- A **partial** scan deletes nothing.
- A late webhook can't bring back, or create, a resource that a later complete scan found gone.

**Partial scans and findings.** If we lose access to part of the account, any finding that depends
on data from there is frozen. It isn't opened or resolved on old data.

**A limitation I kept on purpose:** the brief says one unreadable part stops all deletions. That's
stricter than needed (see my feedback below), but it's the brief's rule, so I followed it.

## 4. What would break first on a much larger account

1. **Applying events.** The worker handles about 150 events a second (it was 8, until a review
   showed the queue's polling was the limit). Past that, run more workers: the version check makes
   it safe to apply events in any order.
2. **Checking for findings** loads the whole account on every change. I'd re-check only what a
   change can affect, plus a slow full check now and then.
3. **Full scans** of a million resources take ~10,000 requests, longer than the interval. I'd rely
   on events, scan each type as often as it changes, and let each part delete on its own.
4. **Writes** go one row at a time. I'd write a whole page at once, with the version check in SQL.
5. **Postgres as the queue** at very high volume. I'd keep it as the outbox and pass jobs on to
   SQS or Kafka.
6. **`received_events` grows forever.** A day of history is enough to catch duplicates.

## 5. Connecting to a real customer account

**`ReadOnlyAccess` can't change anything, but it isn't "configuration only".** It can read the
customer's *data*: files in S3, database rows in DynamoDB, parameters, logs, Lambda code, container
images. One permission, `sqs:Receive*`, even has a side effect: it hides a message from the app
that should get it. And AWS keeps changing the policy, so what the customer granted changes without
them approving it again.

**What I'd change** (in [`infra/scanner-role.yaml`](../infra/scanner-role.yaml)):

- Use `SecurityAudit` plus the exact configuration reads we need, and explicitly deny data reads.
  A deny always wins, even over permissions AWS adds later.
- Trust only dave.io's scanner role, not every identity in dave.io's account.
- Require the ExternalId to be a UUID. It isn't a secret, whatever the template says; it stops
  someone else using our access to the customer's account.
- Deny the "configuration" reads that carry secrets. Even `SecurityAudit` grants some: EC2 user
  data, container environment variables, CloudFormation templates, build and job settings.
- One gap stays: Lambda's environment variables come with the list call we need, and often hold
  secrets. We should drop them before storing anything.

## 6. Adding a new kind of problem, and a new resource type

- **A new problem:** one file with a `detect` function, plus one line to register it. Opening,
  resolving, publishing and logging are already handled. Example:
  [`public-ebs-snapshot.ts`](../backend/src/modules/findings/detectors/public-ebs-snapshot.ts),
  about 20 lines.
- **A new resource type:** one entry in [`registry.ts`](../backend/src/modules/resource-types/registry.ts),
  saying its scope, how to read its links, and whether every account has it. Scans and events pick
  it up with no other change. Example: snapshots. Even their own event type needed no code.

## 7. What I'd build next, with another week

1. Let each part of a scan delete on its own, and re-check only the findings a change can affect.
2. **A confidence level for each resource's existence.** Today a resource the scans keep missing
   stays "present" until a complete scan. I'd mark it instead, without deleting it (so the brief's
   rule still holds):
   - **present:** a scan or an event saw it recently;
   - **possibly deleted:** a scan read its own part of the account and didn't find it, but the scan
     was partial so it can't delete. A counter shows how many scans in a row missed it;
   - **unknown:** its own part was the one we couldn't read, so there's no evidence either way.

   Seeing it again resets it to present. A complete scan or a deletion event still deletes it.
3. A client for real AWS, and CloudTrail / EventBridge as the event source.
4. Faster writes, and tables split by customer account.
5. Fuller IAM checks (deny statements in attached policies, organisation policies), or use AWS's
   own IAM Access Analyzer.
6. Better metrics, and tracing.
7. Upgrade to NestJS 11 (Express 5) and zod 4, which clears the remaining `npm audit` advisories.
   Their reachable parts are already closed: see the details file.

## What the brief got wrong, or could ask better

1. **"If any part of a scan failed, delete nothing"** is stricter than needed. A resource never
   moves between parts, so a part that was read fine proves its own deletions. With the moving
   unreadable part, this rule can block deletions for good. I followed it anyway.
2. **"Heard about since the scan started"** doesn't say when: when it happened, when it arrived,
   or when it was applied? I used applied, the safest.
3. **S3 buckets are global but each reports a region**, which quietly breaks region-based logic.
4. **The webhooks didn't reach the backend** out of the box. I fixed the compose file.
5. **The simulator has more than its README says**: a snapshot type, its own event type, extra
   endpoints. Saying "new types may appear" would make it a stated requirement, not a trap.
6. **Restarting the simulator resets versions to 1**, which a real account never does.
7. **"Admin access" isn't defined.** I took it to mean every action on every resource, or what
   amounts to it (`iam:*` on everything, since the role can then make itself admin; or everything
   except a few non-IAM actions), from any policy, unless a deny or a permissions boundary takes it
   away.
8. **The role template** calls the ExternalId a secret, and doesn't mention that `ReadOnlyAccess`
   reads customer data.
9. **Reviewing by logs is fragile**: `docker compose logs` loses a container's logs when it's
   recreated. The database is the lasting record.

## How I worked

I built this with an AI assistant (Claude), as the brief allows. It drafted code, tests and docs.
I made the decisions at each step, ran it in Docker, and checked the results. I can explain any part.

I worked in phases, each ending with tests and a run against the simulator. Three separate
reviews and my own random tests found bugs; each is fixed, with a test that fails without the fix.
They are listed in the details file.

I also read the simulator's code. Its own Dockerfile decodes `sim.dat` into it; I read it without
changing anything. The backend doesn't depend on anything I found there: it uses only the documented
API. The hidden endpoints appear only in the tests and the checking script, as an answer key.

**How it's checked:** 235 tests, run with a linter and a type check on every push (GitHub
Actions), including random scenarios of my own that don't come from the simulator (300 run). A crash test, where I kill the worker mid-scan. And full runs against the
simulator with five different seeds and settings. Each time, the database matched the simulator
exactly, with every expected finding and one event per opening and resolution.
