# dave.io Engineering Home Assignment

A new customer wants Dave to manage their AWS account. First, they need an accurate, current picture of what's in it.

Build the backend for that: services that scan the account, apply its change events, and raise findings. No need for frontend. We prefer TypeScript; use any framework, database and queue.

`inventory-sim/` plays the AWS account, about 2,000 resources across three regions. **Read [its README](./inventory-sim/README.md) first.** 

## Part 1: Ingest and store

1. **Initial scan.** Your backend calls the simulator's API to list every resource in the account: each type in each region (global types once), page by page. Expect rate limits, server errors and a part of the account you can't read. Retry what can be retried; skip what you can't read and finish the rest.
2. **Listen for changes.** The simulator calls your webhook whenever something changes. Verify the signature, respond fast and queue the work. Events can arrive twice or out of order: use each resource's `version` so neither corrupts your data. Some events only say that a resource changed; fetch it from the API to see how.
3. **Rescan on a schedule.** Events don't tell you everything: some changes send no event, and an event whose delivery keeps failing is dropped. So run a full scan again regularly (how often is up to you) and bring your data in line with what it finds. To decide what's been deleted:
   - A deletion event means the resource is gone.
   - If a scan read every type in every region, anything it didn't return, and that you haven't heard about since the scan started, is gone.
   - If any part of a scan failed, don't delete anything based on it: what's missing may just be unreadable. So record, for each scan, whether every part succeeded.
4. **Store** resources and their relationships, in one model fed by both scans and events.

## Part 2: Findings

5. **Raise findings.** A finding is one problem on one resource, for example "bucket `my-bucket` is public". The list below has four kinds of problem; handle at least three.

   For each kind you handle, write code that looks at the resources you've stored and returns the ones that have that problem. Some kinds need more than one resource to decide; for example, what uses a role depends on your instances and Lambdas.

   Run that code whenever your model of the account changes, after a scan or an event, and compare the result with the findings that are currently open:
   - A problem that wasn't open before: publish a `finding.opened` event.
   - An open problem that's no longer there: publish a `finding.resolved` event.
   - Anything else: publish nothing, so each problem is opened once and resolved once.

   Publish these events on your queue. A consumer that just logs them is enough; we read those logs when we review. For example, a bucket gets a public policy: `finding.opened` for that bucket. Later the policy is removed: `finding.resolved` for the same bucket.

   The kinds of problem:
   - Public S3 buckets
   - IAM roles with admin access, and what uses them
   - EC2 instances in a public subnet
   - EBS volumes and Elastic IPs attached to nothing

   Decide from each resource's actual configuration, the way AWS itself would evaluate it, not from its name or tags. Names and tags are written by people and can be wrong.

6. **Make it easy to extend.** Real accounts have far more resource types and kinds of problem than these. Build it so that adding a new kind of problem, or a new resource type to scan and receive events for, is a small change in one obvious place, not edits spread across your code. 

## Requirements

- Your webhook receiver and at least one worker run as separate processes, connected by a queue, all started by `docker compose up`.
- Required: items 1 to 6, finding at least three kinds of problem.
- Log what your system does, in any format: each scan (start, end, what it couldn't read), each event received (applied, or ignored as a duplicate or older version), each deletion and why, and each finding opened or resolved. We review with these logs.
- Bonus: metrics and tracing, dead-letter handling.

## Getting started

```bash
cp .env.example .env
docker compose up -d
# Simulator: http://localhost:4000   Postgres: localhost:5432   Neo4j: http://localhost:7474   (credentials in .env)
```

Events go to `SIM_WEBHOOK_URL`, port 3000 on your machine by default. Also included: `backend/SUGGESTED.md`, an optional layout, and `infra/readonly-role.yaml`, how dave.io accesses customer accounts in production.

## What to send us

A repo we can run by following your README. We check your work through your database (scan states, the account model) and your logs. Add a short **design note**:

- Your queue, and the delivery guarantees you rely on.
- Your storage model, and why it fits.
- How scans and events reconcile: duplicates, ordering, deletions, partial scans.
- What would break first on a much larger account, and what you'd do.
- Connecting to a real customer account: is the `ReadOnlyAccess` in [`infra/readonly-role.yaml`](./infra/readonly-role.yaml) really read-only? What would you change?
- What adding a new kind of problem, and a new resource type, would take.
- What you'd build next with another week.

Send a link (Drive / Dropbox / GitHub) to melihb@dave.io, subject **"dave.io Engineering Assignment — <Your Name>"**. We reply within 5 business days.

## How we evaluate

- **Backend judgment.** Handling an unreliable upstream; events and queues under duplicates, reordering and gaps; idempotent writes; a fitting storage model.
- **Infra literacy.** Reading AWS resources correctly; services that run together cleanly.
- **Code quality.** Clear, well structured, easy to pick up and to extend.
- **Production thinking.** Decisions you'd defend in production; it does what your README says.
- **The brief.** Tell us what we got wrong or could have asked better.

A smaller submission that works and is honestly documented beats a bigger one that half works.

## Ground rules

Use AI tools as much as you like — we do. Just make sure you understand what you send and are ready to explain any part of it. Don't change `inventory-sim/`: we review with our own copy.

Good luck — we're looking forward to seeing what you build.

— The dave.io team
