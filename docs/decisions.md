# Working log

My notes while building this, in the order things were decided and found. Some early decisions
changed later; each one is marked **Later:** with what it became. For how things are now, read
[DESIGN.md](DESIGN.md) and [DESIGN-details.md](DESIGN-details.md).

## 1. First decisions

**Stack.** TypeScript and NestJS, one module per feature, as `backend/SUGGESTED.md` suggests.
Postgres 16 holds everything: resources, relationships, scans, findings. The queue is pg-boss,
which lives in the same Postgres.

**Why one database.** Saving an event id, writing a resource after the version check, updating
findings and publishing finding events can all happen in one Postgres transaction, because pg-boss
jobs are just rows. With a separate graph database and message broker, each of those would be two
writes that can disagree.

*Later:* the starter's Neo4j was left in compose unused at first, then removed.

**Three processes**, all started by `docker compose up`:

| Process | Job |
|---|---|
| `api` | receives webhooks: checks the signature, saves the event id, queues it, answers fast |
| `worker` | scans, applies events, works out deletions, checks for findings, schedules rescans |
| `findings-log` | logs `finding.opened` / `finding.resolved` |

**Queues**: incoming events; one job per scan part (each type in each region, global types once);
closing a scan; findings checks (at most one waiting); finding events for the log.
*Later:* renamed `inventory-event`, `scan-start`, `scan-part`, `scan-finalize`,
`findings-evaluate`, `finding-events`, each with a dead-letter queue.

**Delivery.** At least once, with retries and a dead-letter queue. Correctness comes from handlers
being safe to repeat (event ids, the version check), not from exactly-once delivery.

**Tables, first version**: `resources` (one row per ARN, deleted ones kept), `relationships`,
`scans`, `scan_parts`, `received_events`, `findings` (at most one open per kind and resource).
*Later:* `scans` became `scan_jobs` and `scan_parts` became `scan_job_parts`, as in
`SUGGESTED.md`; relationships store the target as given, id or ARN.

**Adding things.** A new resource type: one registry entry. A new kind of problem: one detector file.

## 2. Traps and undocumented behaviour

I read the brief, the provided files and the simulator itself before building the scans and
findings. The rule I set: follow how AWS evaluates things, never the simulator's particular scenarios.

**Traps in the findings:**

- **A Deny isn't public.** One logs bucket has `Effect: Deny, Principal: "*"`, a common "deny
  insecure transport" rule. Only an Allow can make a bucket public.
- **The public-access block works.** A "downloads" bucket has a public-read policy, but all four
  block settings are on, so it isn't public.
  *Later:* only `RestrictPublicBuckets` neutralises a policy already in place; `BlockPublicPolicy`
  only blocks new ones.
- **The main route table.** A subnet tagged `Tier: private`, with no route table of its own, uses
  the VPC's main table, and that table routes to the internet. So it is public, whatever the tag says.
- **`MapPublicIpOnLaunch` doesn't make a subnet public.** A working route to an internet gateway does.
  A NAT gateway route doesn't.
- **Admin access comes in three shapes:** AWS's AdministratorAccess attached; an inline policy
  allowing everything; a customer policy whose document allows everything. Policies are separate
  resources, so I join role → attached policy → its document. "What uses it": instance → instance
  profile → role, and Lambda → role.
- **Names and tags lie** (`Tier: public`, `old-nat-eip`, ...). Never read them.
- **Attached to nothing:** a volume with no attachment; an Elastic IP with no association.

**Protocol details:**

- The webhook timestamp is in seconds. The signature is `v1=` plus the hex HMAC-SHA256 of
  `{timestamp}.{raw body}`.
- The simulator waits 2 s for an answer, retries after 1, 2, 4, 8 and 16 s, and by default sends
  about 10% of events twice and about 10% out of order.
- Global types must not get a `region` (a 400). A page cursor belongs to its type and region; a
  bad one is a 400 `InvalidCursor`, so the part must start over. The rate limit is about 10 per second.
- A 403 applies to one type in one region, also when fetching one resource.
- Restarting the simulator restarts its versions at 1, so our stored data must be cleared.

**Not in the simulator's README:**

- `GET /v1/catalog`: the regions and resource types.
- `GET /v1/events`: a replayable event log.
- `/admin/advance`, `/admin/reset`, `/admin/state`: test controls.
- A hidden type, `ec2:snapshot` (on with `SIM_ENABLE_SNAPSHOTS=true`), with its own event type
  `ec2.snapshot.permission.changed`. Reviewers test "with different settings", so unknown types and
  events must be logged and acknowledged, never crash or retry forever.

## 3. Decisions after that

1. **Support `ec2:snapshot`**, with a "public snapshot" finding. It's my example of adding a type
   and a kind of problem.
2. **Use `/v1/catalog` only as a filter** on the types we support, with our own list as fallback.
   Don't use `/v1/events`: the rescans are the safety net the brief asks for. Use `/admin/*` only
   in tests.
   *Later:* the backend stopped calling `/v1/catalog` altogether. If it failed with snapshots off,
   every scan became partial and nothing was ever deleted. Scans now use our own list and skip a
   type the account doesn't offer. `/v1/catalog` is used only by the checking script.
3. **Rename the scan tables** (migration 002; applied migrations are never edited).
   *Later:* before submitting, the migrations were folded into one, since no database from before
   existed.
4. **Unreadable parts keep their findings**: nothing opened or resolved on missing data.
   *Later:* narrowed to copies older than the loss of access, and widened to the data a finding
   depends on (route tables, policies).

## 4. The unreadable part moves

With default settings the simulator changes what we can't read: steps 1–5 block
`ec2:volume/us-east-1` (every scan partial, so no deletions), steps 6–10 block nothing (complete
scans, deletions happen), and step 11 blocks `ec2:address/us-east-1`. Elastic IP findings there
must stay open: those addresses disappear from scans because we can't read them, not because
they're gone. Reviewers use other settings, so none of this is hard-coded. The code only follows
"a partial scan deletes nothing" and "unreadable data changes no finding".

## 5. A limitation I kept on purpose

**The brief's rule:** a scan where any part failed infers no deletions at all.

**What it means:** a resource deleted while some part is unreadable, whose deletion event is also
lost, stays in our model until the next complete scan. With default settings nothing clears after
step 11, so it stays for good. I saw it happen in a test run.

**Why it's rare:** a deletion event removes the resource at once; the gap needs a lost event *and*
an unreadable part. And it errs the safe way: it keeps something that's gone, rather than deleting
something that exists.

**A better rule** (in the design note's feedback on the brief): judge each part on its own. A
resource never moves between parts, so a part that was read fine proves its own deletions,
whatever happened elsewhere. I didn't build it: the brief states the rule, and reviewers check that
partial scans delete nothing.

## 6. The limitation, seen live; rescans every minute

In a full run, the model matched the simulator except for one Lambda. It was deleted at step 8
with no event. The only complete scan had read its part 3 seconds earlier, and from step 11 every
scan was partial. Within the brief's rule, the fix is to scan more often: every minute instead of
every three. The window between the last silent deletion (step 8) and the new block (step 11) is
about 3 minutes, so that's two or three complete scans inside it. A scan is about 40 requests,
about 5 seconds.

## 7. Testing under harsh settings, and the bug it found

The checking script, `backend/scripts/verify-against-sim.py`, compares the database with the
simulator without using our code: resources, relationships, findings worked out again from the raw
data, one opened (and at most one resolved) event per finding, every webhook handled, no stuck
scans, nothing dead-lettered.

Harsh run: seed 7, 20% server errors, half the webhooks sent twice and half out of order, 5
requests per second, 400 ms delay, snapshots on, a step every 20 s.

**Bug:** only one scan in six minutes. pg-boss's scheduler sends through an internal queue it
creates at startup, and hides errors from that step. When the three processes start together, that
step can fail, and no scheduled job is ever sent. **Fix:** no pg-boss scheduler. Each worker checks
every 15 s and asks for "this minute's scan", which pg-boss's unique index allows exactly once,
however many workers ask. A test starts three processes on an empty database and checks there's
exactly one job.

**After the fix:** a scan every minute; the database identical to the simulator; 130 of 130
expected findings open and nothing else; exactly one opened (and one resolved where fixed) event
per finding.

## 8. After the first complete version

The rest is in [DESIGN-details.md](DESIGN-details.md#bugs-i-found-and-fixed), bugs 8 to 23:
- three reviews of the finished code, each with fixes;
- dropping the catalog endpoint;
- a heartbeat so a crashed worker doesn't block scans;
- my own random scenarios, which found one more bug;
- a final code review;
- a linter and CI (GitHub Actions) running every test on each push.
