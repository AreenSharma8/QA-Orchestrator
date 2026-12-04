-- Runs as first-class records. A test session (app_test_sessions) can have many runs: the first start, retries of a
-- failed or interrupted run, later re-runs. The database is the source of truth for run state; Redis only delivers jobs.

CREATE TABLE IF NOT EXISTS app_runs (
  id            text PRIMARY KEY,                      -- run_<hex>; also the queue job id
  session_id    text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  workspace_id  text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  project       text NOT NULL,                         -- the target host (www. stripped): concurrency is per project
  kind          text NOT NULL DEFAULT 'interactive' CHECK (kind IN ('interactive','pr','scheduled')),
  state         text NOT NULL CHECK (state IN ('queued','running','retrying','interrupted','passed','failed','cancelled')),
  outcome       text CHECK (outcome IN ('completed','defect_detected','failed','cancelled')), -- the test result once finished
  attempt       integer NOT NULL DEFAULT 0,            -- executions started (1 = first try)
  max_attempts  integer NOT NULL DEFAULT 3,
  recoveries    integer NOT NULL DEFAULT 0,            -- times a stalled execution was picked up again
  error         text,
  error_kind    text CHECK (error_kind IN ('retryable','fatal','stalled','cancelled')),
  retry_of      text REFERENCES app_runs(id) ON DELETE SET NULL, -- set when started from the dead-letter list
  created_by    text REFERENCES app_users(id) ON DELETE SET NULL,
  next_seq      integer NOT NULL DEFAULT 1,            -- next app_run_events.seq for this run
  heartbeat_at  timestamptz,                           -- written by the worker while the run executes
  created_at    timestamptz NOT NULL DEFAULT now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
CREATE INDEX IF NOT EXISTS app_runs_session ON app_runs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS app_runs_active ON app_runs(state) WHERE state IN ('queued','running','retrying');
CREATE INDEX IF NOT EXISTS app_runs_project_active ON app_runs(project) WHERE state IN ('running');
CREATE INDEX IF NOT EXISTS app_runs_dead ON app_runs(workspace_id, finished_at DESC) WHERE state IN ('failed','interrupted');

-- Every state transition (and other run-level events), numbered per run. Phase 4 replays these to reconnecting clients.
CREATE TABLE IF NOT EXISTS app_run_events (
  run_id     text NOT NULL REFERENCES app_runs(id) ON DELETE CASCADE,
  seq        integer NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  type       text NOT NULL,                            -- transition | attempt | error | note
  from_state text,
  to_state   text,
  data       jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (run_id, seq)
);

-- Steps of a run, written idempotently: the same (run_id, step_id) written twice is one row.
CREATE TABLE IF NOT EXISTS app_run_steps (
  run_id   text NOT NULL REFERENCES app_runs(id) ON DELETE CASCADE,
  step_id  text NOT NULL,                              -- s0001, s0002 ... in run order
  attempt  integer NOT NULL,
  text     text NOT NULL,
  status   text NOT NULL,                              -- info | pass | fail | warn
  at       timestamptz NOT NULL,
  PRIMARY KEY (run_id, step_id)
);

-- Defects found by a run (the run folder keeps the evidence files; this is the queryable index).
CREATE TABLE IF NOT EXISTS app_defects (
  run_id       text NOT NULL REFERENCES app_runs(id) ON DELETE CASCADE,
  defect_id    text NOT NULL,
  session_id   text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  project      text NOT NULL,
  kind         text NOT NULL,
  title        text NOT NULL,
  url          text,
  source       text,
  found_at     timestamptz NOT NULL,
  evidence     jsonb NOT NULL DEFAULT '{}'::jsonb,     -- screenshot / console / network file names in the run folder
  PRIMARY KEY (run_id, defect_id)
);
CREATE INDEX IF NOT EXISTS app_defects_project ON app_defects(workspace_id, project, found_at DESC);

-- Backfill: one finished run per session that already has a result, so earlier runs appear in the new model.
INSERT INTO app_runs (id, session_id, workspace_id, project, state, outcome, attempt, error, created_at, started_at, finished_at)
SELECT 'run_' || substr(md5(s.id), 1, 20), s.id, s.workspace_id,
       regexp_replace(lower(coalesce(substring(s.target_url from '^[a-zA-Z]+://([^/:?#]+)'), s.target_url)), '^www\.', ''),
       CASE WHEN s.run->>'outcome' IN ('completed','defect_detected') THEN 'passed'
            WHEN s.run->>'outcome' = 'cancelled' THEN 'cancelled' ELSE 'failed' END,
       CASE WHEN s.run->>'outcome' IN ('completed','defect_detected','failed','cancelled') THEN s.run->>'outcome' ELSE 'failed' END,
       1, s.run->>'error', s.created_at,
       coalesce((s.run->>'startedAt')::timestamptz, s.created_at), coalesce((s.run->>'finishedAt')::timestamptz, s.updated_at)
  FROM app_test_sessions s
 WHERE s.run IS NOT NULL AND s.state IN ('completed','defect_detected','failed')
ON CONFLICT (id) DO NOTHING;
