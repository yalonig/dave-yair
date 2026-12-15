# AWS account inventory: scans, change events, findings

Backend for the dave.io engineering assignment (brief: [`docs/ASSIGNMENT.md`](docs/ASSIGNMENT.md)).
It keeps an accurate, current model of an AWS account (played by `inventory-sim/`) from full
scans and change events, and raises findings (`finding.opened` / `finding.resolved`) for
public S3 buckets, admin IAM roles and what uses them, EC2 instances in public subnets,
unattached EBS volumes and Elastic IPs, and, as the worked "add a new type" example,
publicly shared EBS snapshots.

**Read next:** [`docs/DESIGN.md`](docs/DESIGN.md), the design note (queue, storage, reconciliation,
scale, ReadOnlyAccess, extending, next steps, feedback on the brief), and, for the details behind
it, [`docs/DESIGN-details.md`](docs/DESIGN-details.md).

## Run it

Requires Docker with Compose v2. Nothing else (no local Node needed).

```bash
cp .env.example .env
docker compose up -d --build
```

That starts five containers: `postgres`, `inventory-sim`, and the
backend's three processes, built from one image:

| Service        | Does |
|----------------|------|
| `api`          | Webhook receiver on :3000: verifies the signature, records the event id, enqueues, answers in milliseconds. Also `/healthz`, `/readyz`, `/metrics`. |
| `worker`       | Scans (startup, then every minute), applies events, infers deletions, evaluates findings, records dead letters. |
| `findings-log` | Consumes `finding.opened` / `finding.resolved` from the queue and logs them. |

The queue is [pg-boss](https://github.com/timgr/pg-boss), in the same Postgres. Within ~10 s
the first scan has finished and ~130 findings are open; the sim then changes the account about
once a minute for ~11 minutes, and you can watch the events and findings follow.

**Starting over.** `docker compose restart inventory-sim` restarts the sim's history at version 1,
so our stored versions would make every new event look old. Reset both together:

```bash
docker compose down -v && docker compose up -d --build
```

## What to look at

### Logs

One JSON object per line, each with `process` and `component`. Filters for what the brief asks to see:

| What | PowerShell | bash + jq |
|---|---|---|
| Scans: start, end, what couldn't be read | `docker compose logs worker \| Select-String '"component":"scan"'` | `docker compose logs --no-log-prefix worker \| jq -c 'select(.component=="scan")'` |
| Each event received, then applied or ignored (duplicate / older version) | `docker compose logs api worker \| Select-String 'event (received\|applied\|ignored\|not applied)'` | `... \| jq -c 'select(.component=="webhook" or .component=="events")'` |
| Each deletion and why | `docker compose logs worker \| Select-String 'resource deleted'` | `... \| jq -c 'select(.msg \| startswith("resource deleted"))'` |
| Each finding opened or resolved | `docker compose logs findings-log \| Select-String 'finding\.'` | `docker compose logs --no-log-prefix findings-log \| jq -c .` |
| Jobs that exhausted their retries | `docker compose logs worker \| Select-String 'dead-lettered'` | `... \| jq -c 'select(.component=="dead-letters")'` |

Every finding event carries a `cause` (`scan 12 complete`, `event evt_...`): grep for that id to
follow a finding back through the worker and api logs to the scan or webhook that caused it.

### Database

```bash
docker compose exec postgres psql -U dave -d dave
```

```sql
-- Scans: complete = every slice read; only complete scans infer deletions.
SELECT id, trigger, status, parts_ok, parts_failed, deleted_count, finished_at - started_at AS took
  FROM scan_jobs ORDER BY id DESC LIMIT 10;
-- What a scan could not read, and why.
SELECT scan_job_id, resource_type, region, status, error FROM scan_job_parts WHERE status <> 'succeeded';

-- The account model: one row per ARN, fed by scans and events. Deleted rows stay as tombstones.
SELECT resource_type, count(*) FILTER (WHERE NOT deleted) AS live, count(*) FILTER (WHERE deleted) AS deleted
  FROM resources GROUP BY 1 ORDER BY 1;
SELECT from_arn, kind, target_ref FROM relationships LIMIT 20;        -- edges derived from attributes

-- Webhook events: deliveries > 1 = duplicates; outcome = what the worker did.
SELECT event_type, version, deliveries, outcome, detail FROM received_events ORDER BY received_at;

-- Findings, with the evidence that makes each one a problem.
SELECT kind, status, resource_arn, details, opened_at, resolved_at, resolution FROM findings ORDER BY opened_at;

SELECT queue, data, error FROM dead_letters;                           -- jobs that exhausted retries
```

### Metrics

`http://localhost:3000/metrics` (Prometheus text). Read from Postgres at scrape time, so one endpoint
covers all three processes: resources by type, scans by status, age of the last scan and of the last
*complete* scan, webhook outcomes and duplicates, open findings by kind and severity, queue backlog,
dead letters. What each is for: [DESIGN-details.md](docs/DESIGN-details.md#observability).

## Configuration

All optional; set in `.env` or the `environment:` block of `docker-compose.yml`. Validated at startup
(a bad value stops the process with a message naming it).

| Variable | Default | Meaning |
|---|---|---|
| `SIM_WEBHOOK_SECRET` | `change-me-webhook-secret` | Shared with the sim; HMAC key for webhook signatures |
| `SIM_WEBHOOK_URL` | `http://api:3000/webhooks/inventory` | Read by the sim: where it sends events |
| `RESCAN_INTERVAL_MINUTES` | `1` | Full rescan cadence (a scan of this account is ~40 requests, ~5 s) |
| `INVENTORY_RPS` / `INVENTORY_CONCURRENCY` | `8` / `4` | Request budget for the inventory API (the sim allows 10 rps) |
| `INVENTORY_MAX_ATTEMPTS` / `INVENTORY_TIMEOUT_MS` | `6` / `10000` | Retries for 5xx, timeouts, network errors (429s have their own budget) |
| `INVENTORY_REGIONS` | `us-east-1,eu-west-1,ap-southeast-2` | Regions every scan reads (the account's three) |
| `SCAN_PART_STALE_SECONDS` | `60` | A scan part with no heartbeat for this long belongs to a dead worker: marked failed, scan closes partial |
| `SCAN_TIMEOUT_MINUTES` | `15` | Backstop: a scan still running after this is marked failed |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max age of a webhook timestamp (replay protection) |
| `LOG_LEVEL` | `info` | `debug` adds framework and per-job detail |

## Tests

```bash
cd backend && npm ci
npm test                                   # unit tests, no services needed
```

Integration tests use real Postgres and, for some, the real sim. With `docker compose up` running:

```bash
docker compose exec postgres createdb -U dave dave_test       # once; tests wipe and migrate it
TEST_DATABASE_URL=postgres://dave:dave@localhost:5432/dave_test INVENTORY_API_URL=http://localhost:4000 \
  npm run test:integration
```

(PowerShell: `$env:TEST_DATABASE_URL="postgres://dave:dave@localhost:5432/dave_test"; $env:INVENTORY_API_URL="http://localhost:4000"; npm run test:integration`.)
The test helper refuses any database whose name does not end in `_test`.

`fuzz.db.test.ts` runs our own random scenarios (30 by default; `FUZZ_SEEDS=300` for more,
`FUZZ_ONLY=<seed>` to replay one). A failure names its seed and prints the history of the resource
involved.

**End-to-end verifier.** `backend/scripts/verify-against-sim.py` re-reads the sim over HTTP and checks
everything stored against it, independently of the backend's code: model vs sim, relationships vs
attributes, findings re-derived from raw attributes, one `opened` (and at most one `resolved`) event per
finding, all webhooks processed, no stuck scans, no dead letters. As its answer key it reads the
sim's undocumented `/admin/state` and `/v1/catalog`, which the backend itself never calls. Needs
python3 and `psql`:

```bash
PGPASSWORD=dave python3 backend/scripts/verify-against-sim.py http://localhost:4000 dave
```

Results of running it under the default and much harsher sim settings: [DESIGN-details.md § Verification](docs/DESIGN-details.md#verification).

## Layout

```
backend/src/
  main-api.ts, main-worker.ts, main-findings-log.ts   one entry per process
  config/            validated configuration
  db/                pool + transactions, migrations (run by every process; advisory-locked)
  queue/             pg-boss wrapper; every queue, its retry policy and dead-letter queue
  modules/
    inventory-client/  the only code that calls the inventory API: paging, retries, 429s, rate limit
    resource-types/    registry: one entry per resource type (scope + relationships)
    inventory-store/   the only code that writes the model; version rules in write-decision.ts
    discovery/         scans: planning, parts, closing, deletion inference, rescan timer
    events/            webhook receiver (api) and event application (worker)
    findings/          account model, policy evaluation, one detector per kind, open/resolve engine
    findings-log/      consumer of finding events
    dead-letters/      consumer of every dead-letter queue
    health/            /healthz, /readyz, /metrics
backend/test/        unit/, integration/, fakes/ (in-memory inventory API), support/
backend/scripts/     verify-against-sim.py
docs/                DESIGN.md (design note), DESIGN-details.md (the details behind it),
                     decisions.md (working log), ASSIGNMENT.md (the brief)
infra/               readonly-role.yaml (as provided), scanner-role.yaml (proposed replacement)
```

`backend/SUGGESTED.md` was a suggestion; where this layout differs (three entry points, Postgres
instead of a Neo4j `graph` module, a type registry instead of per-type scanner classes), the design
note says why.
