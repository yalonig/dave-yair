# Backend — suggested layout

> This is a **suggestion**, not a requirement. You may pick any backend stack
> you'd actually run in production. We've used **NestJS** as the example
> below because it pairs cleanly with the layered, module-per-feature shape
> we lean toward at dave.io.
>
> If you use a different framework, ignore the file/folder names — what we
> care about is that the module boundaries are clear and that you can
> defend them.

## Recommended structure (NestJS-flavored)

```
backend/
├── package.json
├── tsconfig.json
├── nest-cli.json
├── .env                          # gitignored; copy of ../.env.example
├── src/
│   ├── main.ts                   # bootstrap, global pipes, etc.
│   ├── app.module.ts             # root module wiring
│   ├── config/                   # env validation, typed config service
│   ├── common/
│   │   ├── filters/              # exception filters
│   │   ├── interceptors/         # logging, timing
│   │   └── pipes/                # validation pipes
│   ├── modules/
│   │   ├── inventory-client/     # the only code that calls the inventory API: paging, retries, rate limits
│   │   ├── discovery/            # scan orchestration: queues, workers, retries
│   │   ├── ingest/               # per-type scanners over the inventory API (EC2, S3, IAM, ...)
│   │   ├── graph/                # Neo4j repositories + cypher
│   │   ├── events/               # webhook receiver, signature check, event → model mapping
│   │   ├── findings/             # code that finds each kind of problem, and the finding events
│   │   └── health/               # liveness / readiness
│   └── lib/                      # shared utilities, no business logic
└── test/
    ├── unit/
    └── integration/
```

## Suggested responsibilities per module

- **inventory-client** — the only code that talks to the inventory API. Owns paging, retries, backoff on `429` and `Retry-After`, and turning errors into something the scan can record.
- **discovery** — kicks off scans, tracks job state in Postgres (`scan_jobs` table), emits progress events.
- **ingest** — per-type scanners. Each scanner is its own file/class so adding a type doesn't ripple through the codebase.
- **graph** — the only place that talks to Neo4j. Exposes a typed repository so the rest of the app doesn't write Cypher inline.
- **events** — receives webhooks, checks signatures, answers fast and queues the work. Maps each event type into the same internal model the scanners write to.
- **findings** — the code that finds each kind of problem when resources change, and the `finding.opened` / `finding.resolved` events it publishes.

## Things we'd expect to see, regardless of framework

- Background work on a queue, with the webhook receiver and the workers as separate processes.
- Honest handling of partial failures — one failed call shouldn't kill a scan.
- A client for the inventory API that can be swapped for a fake in tests.

## Useful libraries (suggestions only)

- `neo4j-driver` — official Bolt driver.
- A relational layer of your choice: Prisma, Drizzle, TypeORM, Kysely. We have no preference.
- A queue of your choice: Kafka, RabbitMQ, BullMQ, NATS, pg-boss, or anything you can defend.

Pick what you know. We'd rather see a stack you can defend than a stack you're learning on the assignment.
