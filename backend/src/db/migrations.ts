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
CREATE TABLE scans (
  id            BIGSERIAL PRIMARY KEY,
  trigger       TEXT NOT NULL,                         -- 'startup' | 'schedule' | 'manual'
  status        TEXT NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'complete', 'partial', 'failed')),
  started_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at   TIMESTAMPTZ,
  parts_total   INT NOT NULL DEFAULT 0,
  parts_ok      INT NOT NULL DEFAULT 0,
  parts_failed  INT NOT NULL DEFAULT 0,
  deleted_count INT NOT NULL DEFAULT 0
);

-- One row per (type, region) slice of a scan; global types use region 'global'.
CREATE TABLE scan_parts (
  scan_id        BIGINT NOT NULL REFERENCES scans(id) ON DELETE CASCADE,
  resource_type  TEXT NOT NULL,
  region         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  pages          INT NOT NULL DEFAULT 0,
  resource_count INT NOT NULL DEFAULT 0,
  attempts       INT NOT NULL DEFAULT 0,
  error          TEXT,
  started_at     TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  PRIMARY KEY (scan_id, resource_type, region)
);

-- The account model. One row per ARN, fed by scans and events alike.
-- A deleted resource stays as a tombstone (deleted = true, with its version)
-- so a late, older event cannot bring it back.
CREATE TABLE resources (
  arn               TEXT PRIMARY KEY,
  resource_id       TEXT NOT NULL,
  resource_type     TEXT NOT NULL,
  region            TEXT NOT NULL,
  account_id        TEXT NOT NULL,
  version           INT  NOT NULL,
  deleted           BOOLEAN NOT NULL DEFAULT false,
  tags              JSONB NOT NULL DEFAULT '{}'::jsonb,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_modified     TIMESTAMPTZ,
  last_seen_scan_id BIGINT,
  last_seen_at      TIMESTAMPTZ,      -- last time a scan returned it
  last_event_at     TIMESTAMPTZ,      -- last time an event touched it
  deleted_at        TIMESTAMPTZ,
  deleted_reason    TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX resources_id_idx   ON resources (resource_id);
CREATE INDEX resources_type_idx ON resources (resource_type, region) WHERE NOT deleted;

-- Edges derived from attributes. Targets are referenced by id (that is how
-- AWS attributes reference each other) and resolved via resources.resource_id.
CREATE TABLE relationships (
  from_arn TEXT NOT NULL REFERENCES resources(arn) ON DELETE CASCADE,
  kind     TEXT NOT NULL,
  to_id    TEXT NOT NULL,
  PRIMARY KEY (from_arn, kind, to_id)
);
CREATE INDEX relationships_to_idx ON relationships (to_id);

-- Every webhook delivery we accepted, keyed by the simulator's event id, so a
-- redelivery is recognised as a duplicate.
CREATE TABLE received_events (
  event_id     TEXT PRIMARY KEY,
  event_type   TEXT NOT NULL,
  arn          TEXT NOT NULL,
  version      INT  NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  outcome      TEXT,                 -- applied | stale | duplicate | failed
  detail       TEXT
);

-- One problem on one resource. At most one open finding per (kind, resource).
CREATE TABLE findings (
  id           BIGSERIAL PRIMARY KEY,
  kind         TEXT NOT NULL,
  resource_arn TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  opened_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX findings_one_open ON findings (kind, resource_arn) WHERE status = 'open';
`,
  },
  {
    id: '002_rename_scan_tables',
    // Match the names in backend/SUGGESTED.md, which reviewers query.
    sql: `
ALTER TABLE scans RENAME TO scan_jobs;
ALTER TABLE scan_parts RENAME TO scan_job_parts;
ALTER TABLE scan_job_parts RENAME COLUMN scan_id TO scan_job_id;
ALTER TABLE resources RENAME COLUMN last_seen_scan_id TO last_seen_scan_job_id;
`,
  },
  {
    id: '003_relationship_refs_and_tombstones',
    sql: `
-- AWS attributes reference other resources sometimes by id (subnet-..., sg-...)
-- and sometimes by ARN (a Lambda's Role, a role's PolicyArn). Store the
-- reference as given; lookups match it against resources.resource_id or arn.
ALTER TABLE relationships RENAME COLUMN to_id TO target_ref;
ALTER INDEX relationships_to_idx RENAME TO relationships_target_idx;

-- A deletion event carries the ARN but not the id. We still store a tombstone
-- for it, so a late, older create event cannot bring the resource back.
ALTER TABLE resources ALTER COLUMN resource_id DROP NOT NULL;
`,
  },
  {
    id: '004_scan_detail',
    sql: `
-- 'denied' (403: not allowed to read this slice) is kept apart from 'failed'
-- (errors that outlasted every retry). Both make a scan partial.
ALTER TABLE scan_job_parts DROP CONSTRAINT scan_parts_status_check;
ALTER TABLE scan_job_parts ADD CONSTRAINT scan_job_parts_status_check
  CHECK (status IN ('pending', 'running', 'succeeded', 'denied', 'failed'));

-- How the scan decided what to read, and what it skipped on purpose.
ALTER TABLE scan_jobs ADD COLUMN slice_source TEXT;            -- 'catalog' | 'registry-fallback'
ALTER TABLE scan_jobs ADD COLUMN unsupported_types TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE scan_jobs ADD COLUMN error TEXT;
ALTER TABLE scan_job_parts ADD COLUMN created_count INT NOT NULL DEFAULT 0;
ALTER TABLE scan_job_parts ADD COLUMN updated_count INT NOT NULL DEFAULT 0;
CREATE INDEX scan_jobs_status_idx ON scan_jobs (status, started_at DESC);
`,
  },
  {
    id: '005_event_detail',
    sql: `
-- What reviewers need to follow each event: what it was about, when it happened,
-- how many times it was delivered, and what we did with it.
ALTER TABLE received_events ADD COLUMN resource_type TEXT;
ALTER TABLE received_events ADD COLUMN occurred_at TIMESTAMPTZ;
ALTER TABLE received_events ADD COLUMN deliveries INT NOT NULL DEFAULT 1;
ALTER TABLE received_events ADD COLUMN last_delivery_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX received_events_arn_idx ON received_events (arn, received_at DESC);
`,
  },
  {
    id: '006_finding_detail',
    sql: `
ALTER TABLE findings ADD COLUMN title TEXT;
ALTER TABLE findings ADD COLUMN severity TEXT;
ALTER TABLE findings ADD COLUMN resource_type TEXT;
ALTER TABLE findings ADD COLUMN region TEXT;
ALTER TABLE findings ADD COLUMN resolution TEXT;             -- why it was resolved
ALTER TABLE findings ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX findings_resource_idx ON findings (resource_arn, opened_at DESC);
`,
  },
  {
    id: '007_dead_letters',
    sql: `
-- Jobs that exhausted their retries. One row per dead job: where it came from,
-- what it carried, and the last error. Replayable by re-sending data to queue.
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
];
