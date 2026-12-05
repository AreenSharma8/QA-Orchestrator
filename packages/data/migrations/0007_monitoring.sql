-- Monitoring (Phase 8): scheduled read-only re-runs of a planned test session, and alerts on confirmed failures.

-- A schedule repeats one session's run every N minutes as a "scheduled" run. Scheduled runs are forced read-only
-- (public pages only: no login, sign-up, cart or order) whatever the session's plan says.
CREATE TABLE IF NOT EXISTS app_schedules (
  id             text PRIMARY KEY,                       -- sch_<hex>
  workspace_id   text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  session_id     text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  every_minutes  integer NOT NULL CHECK (every_minutes >= 5 AND every_minutes <= 10080),
  enabled        boolean NOT NULL DEFAULT true,
  next_due_at    timestamptz NOT NULL DEFAULT now(),     -- the scheduler starts a run when this has passed
  last_run_id    text REFERENCES app_runs(id) ON DELETE SET NULL,
  last_note      text,                                   -- why the last tick did not start a run (busy, site removed...)
  created_by     text REFERENCES app_users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id)
);
CREATE INDEX IF NOT EXISTS app_schedules_due ON app_schedules(next_due_at) WHERE enabled;

-- An alert is opened only when a problem is CONFIRMED: seen in at least 2 of the schedule's last 3 finished runs.
-- One failure alone is treated as a possible flake. It is resolved when the last 2 runs no longer show it.
CREATE TABLE IF NOT EXISTS app_alerts (
  id             text PRIMARY KEY,                       -- alr_<hex>
  workspace_id   text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  schedule_id    text NOT NULL REFERENCES app_schedules(id) ON DELETE CASCADE,
  project        text NOT NULL,
  key            text NOT NULL,                          -- defect kind + normalised title, or "run:failed"
  title          text NOT NULL,
  state          text NOT NULL CHECK (state IN ('open','resolved')),
  seen           integer NOT NULL,                       -- in how many of the last runs it appeared when opened
  runs           text[] NOT NULL,                        -- the runs that confirmed it
  opened_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at    timestamptz,
  resolved_by    text,                                   -- the run after which it was resolved
  notified       jsonb NOT NULL DEFAULT '{}'::jsonb      -- delivery result: { webhook: status | error }
);
CREATE UNIQUE INDEX IF NOT EXISTS app_alerts_open ON app_alerts(schedule_id, key) WHERE state = 'open';
CREATE INDEX IF NOT EXISTS app_alerts_ws ON app_alerts(workspace_id, opened_at DESC);
