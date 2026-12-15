# AWS account inventory

My backend for the dave.io engineering assignment ([the brief](docs/ASSIGNMENT.md)).

It keeps an up-to-date picture of an AWS account, played here by `inventory-sim/`. It reads the
account with full scans, applies the change events the account sends, and raises a finding for
each problem it sees:

- public S3 buckets
- IAM roles with admin access, and what uses them
- EC2 instances in a public subnet
- EBS volumes and Elastic IPs attached to nothing
- publicly shared EBS snapshots (my example of adding a new type and a new problem)

The design note is [`docs/DESIGN.md`](docs/DESIGN.md). The longer version, with rule tables and
everything I tested, is [`docs/DESIGN-details.md`](docs/DESIGN-details.md).

## Run it

You need Docker with Compose v2, nothing else.

```bash
cp .env.example .env
docker compose up -d --build
```

This starts five containers: `postgres`, `inventory-sim`, and three backend processes built from
one image:

| Service | What it does |
|---|---|
| `api` | Receives the webhooks on port 3000: checks the signature, saves the event id, queues the work, answers right away. Also `/healthz`, `/readyz` and `/metrics`. |
| `worker` | Runs the scans (at startup, then every minute), applies events, works out deletions, and checks for findings. |
| `findings-log` | Reads `finding.opened` / `finding.resolved` from the queue and logs them. |

The queue is [pg-boss](https://github.com/timgr/pg-boss), which lives in the same Postgres.

About 10 seconds after startup the first scan is done and about 127 findings are open. The
simulator then changes the account once a minute for about 11 minutes, and you can watch the
events and findings follow.

**Starting over.** Restarting only the simulator starts its versions again from 1, and our stored
versions would make every new event look old. So reset both:

```bash
docker compose down -v && docker compose up -d --build
```

## What to look at

### Logs

One JSON line per action. Each line says which `process` and `component` wrote it.

| To see | PowerShell | bash + jq |
|---|---|---|
| Scans: start, end, what couldn't be read | `docker compose logs worker \| Select-String '"component":"scan"'` | `docker compose logs --no-log-prefix worker \| jq -c 'select(.component=="scan")'` |
| Events received, applied or ignored | `docker compose logs api worker \| Select-String 'event (received\|applied\|ignored\|not applied)'` | `... \| jq -c 'select(.component=="webhook" or .component=="events")'` |
| Deletions and why | `docker compose logs worker \| Select-String 'resource deleted'` | `... \| jq -c 'select(.msg \| startswith("resource deleted"))'` |
| Findings opened or resolved | `docker compose logs findings-log \| Select-String 'finding\.'` | `docker compose logs --no-log-prefix findings-log \| jq -c .` |
| Jobs that failed every retry | `docker compose logs worker \| Select-String 'dead-lettered'` | `... \| jq -c 'select(.component=="dead-letters")'` |

Every finding event has a `cause`, such as `scan 12 complete` or `event evt_...`. Search the logs
for it to see the scan or webhook that led to the finding.

### Database

```bash
docker compose exec postgres psql -U dave -d dave
```

```sql
-- Scans. Only a complete scan (every part read) is allowed to delete anything.
SELECT id, trigger, status, parts_ok, parts_failed, deleted_count, finished_at - started_at AS took
  FROM scan_jobs ORDER BY id DESC LIMIT 10;
-- The parts a scan could not read, and why.
SELECT scan_job_id, resource_type, region, status, error FROM scan_job_parts
 WHERE status NOT IN ('succeeded', 'not-offered');

-- The account: one row per resource. Deleted resources are kept, marked deleted.
SELECT resource_type, count(*) FILTER (WHERE NOT deleted) AS live, count(*) FILTER (WHERE deleted) AS deleted
  FROM resources GROUP BY 1 ORDER BY 1;
SELECT from_arn, kind, target_ref FROM relationships LIMIT 20;

-- Webhooks: deliveries > 1 means it arrived more than once; outcome is what we did with it.
SELECT event_type, version, deliveries, outcome, detail FROM received_events ORDER BY received_at;

-- Findings, with the evidence for each.
SELECT kind, status, resource_arn, details, opened_at, resolved_at, resolution FROM findings ORDER BY opened_at;

-- Jobs that failed every retry.
SELECT id, queue, data, error, replayed_at FROM dead_letters;
```

Once the cause of a dead letter is fixed, send it back to its queue:

```bash
docker compose exec worker node dist/main-replay-dead-letters.js --dry-run   # list them
docker compose exec worker node dist/main-replay-dead-letters.js             # or --queue inventory-event, --id 12
```

### Metrics

`http://localhost:3000/metrics`, in Prometheus format. It is read from the database, so one endpoint
covers all three processes: resources by type, scans by status, how long since the last scan and
the last *complete* scan, webhook outcomes, open findings, queue backlog and dead letters. Which ones
are worth an alert: [DESIGN-details.md](docs/DESIGN-details.md#watching-it-run).

## Configuration

All optional. Set them in `.env`: compose passes each one to the backend. A bad value stops the
process at startup with a message naming it.

| Variable | Default | Meaning |
|---|---|---|
| `SIM_WEBHOOK_SECRET` | `change-me-webhook-secret` | Key for the webhook signatures, shared with the simulator |
| `SIM_WEBHOOK_URL` | `http://api:3000/webhooks/inventory` | Where the simulator sends events |
| `RESCAN_INTERVAL_MINUTES` | `1` | How often to run a full scan (one scan here is ~40 requests, ~5 s) |
| `INVENTORY_RPS` / `INVENTORY_CONCURRENCY` | `8` / `4` | Requests per second, and at once, to the inventory API (the simulator allows 10 per second) |
| `INVENTORY_MAX_ATTEMPTS` / `INVENTORY_TIMEOUT_MS` | `6` / `10000` | Retries for server errors and timeouts (a 429 has its own limit) |
| `INVENTORY_PAGE_SIZE` | `100` | Resources per page when listing (the API allows 1 to 100) |
| `INVENTORY_REGIONS` | `us-east-1,eu-west-1,ap-southeast-2` | The regions every scan reads |
| `SCAN_PART_STALE_SECONDS` | `60` | A scan part silent this long belongs to a dead worker: it is marked failed |
| `SCAN_TIMEOUT_MINUTES` | `15` | Last resort: a scan still running after this is marked failed |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Oldest webhook timestamp we accept |
| `LOG_LEVEL` | `info` | `debug` for more detail |

## Tests

```bash
cd backend && npm ci
npm test                       # unit tests, no services needed
npm run lint                   # ESLint; `npm run typecheck` for the compiler
```

GitHub Actions runs all of it on every push, with Postgres and the simulator: see
`.github/workflows/ci.yml`.

The integration tests need Postgres, and two of them need the simulator. With `docker compose up`
running:

```bash
docker compose exec postgres createdb -U dave dave_test       # once
TEST_DATABASE_URL=postgres://dave:dave@localhost:5432/dave_test INVENTORY_API_URL=http://localhost:4000 \
  npm run test:integration
```

In PowerShell: `$env:TEST_DATABASE_URL="postgres://dave:dave@localhost:5432/dave_test"; $env:INVENTORY_API_URL="http://localhost:4000"; npm run test:integration`.
The tests refuse any database whose name doesn't end in `_test`, because they wipe it.

`fuzz.db.test.ts` runs random scenarios of my own, separate from the simulator's: random changes,
lost and late webhooks, parts of the account becoming unreadable. It runs 30 by default.
`FUZZ_SEEDS=300` runs more, and `FUZZ_ONLY=<number>` replays one.

**Checking a run end to end.** `backend/scripts/verify-against-sim.py` compares everything in the
database with the simulator: every resource, relationship and finding, one `opened` (and at most one
`resolved`) event per finding, every webhook handled, no stuck scans. As its answer key it uses the
simulator's undocumented `/admin/state` and `/v1/catalog`; the backend itself never calls them. It
needs python3 and `psql`:

```bash
PGPASSWORD=dave python3 backend/scripts/verify-against-sim.py http://localhost:4000 dave
```

What it found with different simulator settings: [DESIGN-details.md](docs/DESIGN-details.md#how-it-was-checked).

## Where things are

```
backend/src/
  main-api.ts, main-worker.ts, main-findings-log.ts   one entry point per process
  main-replay-dead-letters.ts                         a one-off command
  config/            settings, checked at startup
  db/                database connection and migrations
  queue/             every queue, its retries and its dead-letter queue
  modules/
    inventory-client/  the only code that calls the inventory API (paging, retries, rate limits)
    resource-types/    one entry per resource type
    inventory-store/   the only code that writes resources; the version rule is in write-decision.ts
    discovery/         scans and deletions
    events/            the webhook (api) and applying events (worker)
    findings/          one file per kind of problem, and the code that opens and resolves findings
    findings-log/      logs finding events
    dead-letters/      records jobs that failed every retry, and replays them
    health/            /healthz, /readyz, /metrics
backend/test/        unit and integration tests, and a fake inventory API
backend/scripts/     verify-against-sim.py
docs/                DESIGN.md, DESIGN-details.md, decisions.md (my working notes), ASSIGNMENT.md (the brief)
infra/               readonly-role.yaml (as given) and scanner-role.yaml (my proposed replacement)
```

`backend/SUGGESTED.md` was a suggested layout. Where mine differs (three entry points, Postgres
instead of a Neo4j module, one list of resource types instead of a scanner class per type), the
design note explains why.
