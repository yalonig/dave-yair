/**
 * Schema migrations, applied in order, each exactly once (tracked in
 * `schema_migrations`). Kept as TS strings so they ship inside the build.
 * Never edit an applied migration: add a new one.
 */
export const migrations: { id: string; sql: string }[] = [
  {
    id: '001_init',
    sql: `
-- One row per full scan. complete = every (type, region) part succeeded,
-- which is the only state in which a scan may be used to delete resources.
-- (Table names match backend/SUGGESTED.md.)
CREATE TABLE scan_jobs (
  id                BIGSERIAL PRIMARY KEY,
  trigger           TEXT NOT NULL,                     -- 'startup' | 'schedule' | 'manual'
  status            TEXT NOT NULL DEFAULT 'running'
                    CHECK (status IN ('running', 'complete', 'partial', 'failed')),
  started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at       TIMESTAMPTZ,
  parts_total       INT NOT NULL DEFAULT 0,
  parts_ok          INT NOT NULL DEFAULT 0,
  parts_failed      INT NOT NULL DEFAULT 0,
  deleted_count     INT NOT NULL DEFAULT 0,
  -- How the scan decided what to read, and what it skipped on purpose.
  slice_source      TEXT,                              -- 'catalog' | 'registry-fallback'
  unsupported_types TEXT[] NOT NULL DEFAULT '{}',
  error             TEXT
);
CREATE INDEX scan_jobs_status_idx ON scan_jobs (status, started_at DESC);

-- One row per (type, region) slice of a scan; global types use region 'global'.
-- 'denied' (403: not allowed to read this slice) is kept apart from 'failed'
-- (errors that outlasted every retry). Both make a scan partial.
CREATE TABLE scan_job_parts (
  scan_job_id    BIGINT NOT NULL REFERENCES scan_jobs(id) ON DELETE CASCADE,
  resource_type  TEXT NOT NULL,
  region         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'running', 'succeeded', 'denied', 'failed')),
  pages          INT NOT NULL DEFAULT 0,
  resource_count INT NOT NULL DEFAULT 0,
  created_count  INT NOT NULL DEFAULT 0,
  updated_count  INT NOT NULL DEFAULT 0,
  attempts       INT NOT NULL DEFAULT 0,
  error          TEXT,
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  PRIMARY KEY (scan_job_id, resource_type, region)
);

-- The account model. One row per ARN, fed by scans and events alike.
-- A deleted resource stays as a tombstone (deleted = true, with its version)
-- so a late, older event cannot bring it back. resource_id is nullable: a
-- deletion event for an ARN we never saw carries no id, and still leaves one.
CREATE TABLE resources (
  arn                   TEXT PRIMARY KEY,
  resource_id           TEXT,
  resource_type         TEXT NOT NULL,
  region                TEXT NOT NULL,
  account_id            TEXT NOT NULL,
  version               INT  NOT NULL,
  deleted               BOOLEAN NOT NULL DEFAULT false,
  tags                  JSONB NOT NULL DEFAULT '{}'::jsonb,
  attributes            JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_modified         TIMESTAMPTZ,
  last_seen_scan_job_id BIGINT,
  last_seen_at          TIMESTAMPTZ,  -- last time a scan returned it
  last_event_at         TIMESTAMPTZ,  -- last time an event touched it
  deleted_at            TIMESTAMPTZ,
  deleted_reason        TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX resources_id_idx   ON resources (resource_id);
CREATE INDEX resources_type_idx ON resources (resource_type, region) WHERE NOT deleted;

-- Edges derived from attributes. AWS attributes reference other resources
-- sometimes by id (subnet-..., sg-...) and sometimes by ARN (a Lambda's Role,
-- a role's PolicyArn): the reference is stored as given, and lookups match it
-- against resources.resource_id or arn.
CREATE TABLE relationships (
  from_arn   TEXT NOT NULL REFERENCES resources(arn) ON DELETE CASCADE,
  kind       TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  PRIMARY KEY (from_arn, kind, target_ref)
);
CREATE INDEX relationships_target_idx ON relationships (target_ref);

-- Every webhook delivery we accepted, keyed by the simulator's event id, so a
-- redelivery is recognised as a duplicate: what it was about, when it
-- happened, how many times it was delivered, and what we did with it.
CREATE TABLE received_events (
  event_id         TEXT PRIMARY KEY,
  event_type       TEXT NOT NULL,
  arn              TEXT NOT NULL,
  resource_type    TEXT,
  version          INT  NOT NULL,
  occurred_at      TIMESTAMPTZ,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  deliveries       INT NOT NULL DEFAULT 1,
  last_delivery_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at     TIMESTAMPTZ,
  outcome          TEXT,             -- applied | stale | already-current | not-found | ...
  detail           TEXT
);

-- One problem on one resource. At most one open finding per (kind, resource).
CREATE TABLE findings (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,
  resource_arn  TEXT NOT NULL,
  resource_type TEXT,
  region        TEXT,
  title         TEXT,
  severity      TEXT,
  status        TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  details       JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at   TIMESTAMPTZ,
  resolution    TEXT                 -- why it was resolved
);
CREATE UNIQUE INDEX findings_one_open ON findings (kind, resource_arn) WHERE status = 'open';

-- Jobs that exhausted their retries. One row per dead job: where it came from,
-- what it carried, and the last error. replayed_at is for the replay command
-- listed in the design note's next steps (re-send data to queue).
CREATE TABLE dead_letters (
  id          BIGSERIAL PRIMARY KEY,
  queue       TEXT NOT NULL,
  dead_job_id TEXT NOT NULL UNIQUE,     -- the job id in the dead-letter queue (idempotent insert)
  data        JSONB,
  error       JSONB,
  dead_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  replayed_at TIMESTAMPTZ
);
`,
  },
  {
    id: '002_absence_and_heartbeats',
    sql: `
-- For deleted_reason = 'absent-from-scan': start of the complete scan that did
-- not return the resource. A delayed event that happened before this proves only
-- that it existed before the scan, so it cannot bring the resource back.
ALTER TABLE resources ADD COLUMN absent_as_of TIMESTAMPTZ;

-- A running part's worker updates this every few seconds. A part whose heartbeat
-- stops belongs to a dead worker: it is marked failed (the scan becomes partial
-- and deletes nothing) instead of blocking every new scan until a long timeout.
ALTER TABLE scan_job_parts ADD COLUMN heartbeat_at TIMESTAMPTZ;
`,
  },
  {
    id: '003_registry_planned_scans',
    sql: `
-- Scans are planned from our type registry and the configured regions, using
-- only the documented API, so how a scan chose its slices is no longer recorded.
ALTER TABLE scan_jobs DROP COLUMN slice_source;
ALTER TABLE scan_jobs DROP COLUMN unsupported_types;

-- 'not-offered': an optional type (e.g. ec2:snapshot) the account does not have,
-- rejected by the API with a 400. Skipped without making the scan partial.
ALTER TABLE scan_job_parts DROP CONSTRAINT scan_job_parts_status_check;
ALTER TABLE scan_job_parts ADD CONSTRAINT scan_job_parts_status_check
  CHECK (status IN ('pending', 'running', 'succeeded', 'denied', 'failed', 'not-offered'));
`,
  },
];
