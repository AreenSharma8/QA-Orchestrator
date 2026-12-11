-- Defect registry: one row per unique defect of a project (a site), across every run.
-- Identity is a deterministic fingerprint (packages/core/src/triage.ts); the permanent number (BUG-0001) never changes.
CREATE TABLE IF NOT EXISTS app_defect_registry (
  workspace_id    text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  project         text NOT NULL,                       -- the site's host, e.g. layerscache.com
  fingerprint     text NOT NULL,
  bug_no          integer NOT NULL,                    -- BUG-0001, per workspace and project
  category        text NOT NULL,                       -- functional, http, network, console, accessibility, performance, security, content, ai, visual
  check_id        text NOT NULL,
  title           text NOT NULL,
  severity        text NOT NULL,                       -- CRITICAL, HIGH, MEDIUM, LOW, INFO
  severity_reason text NOT NULL,
  status          text NOT NULL,                       -- OPEN, REOPENED, RESOLVED, INTERMITTENT, SUSPECTED, NOT_REPRODUCED, NEEDS_VERIFICATION, FALSE_POSITIVE, WONT_FIX
  status_reason   text NOT NULL DEFAULT '',
  manual          boolean NOT NULL DEFAULT false,      -- status set by a person (FALSE_POSITIVE, WONT_FIX): runs never change it
  confidence      text NOT NULL,                       -- best confidence of the last observation
  first_party     boolean NOT NULL DEFAULT true,
  route           text NOT NULL DEFAULT '/',
  element         text NOT NULL DEFAULT '',
  request         jsonb,                               -- network defects: method, host, path template
  pages           jsonb NOT NULL DEFAULT '[]'::jsonb,  -- every route template it was seen on
  environments    jsonb NOT NULL DEFAULT '[]'::jsonb,  -- browsers / screen sizes (cross-browser grid)
  history         jsonb NOT NULL DEFAULT '[]'::jsonb,  -- last 20 runs: run, at, seen, covered, confidence
  times_seen      integer NOT NULL DEFAULT 0,
  first_seen      timestamptz NOT NULL,
  last_seen       timestamptz,
  first_session   text NOT NULL,
  last_session    text,
  triage_version  text NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project, fingerprint),
  UNIQUE (workspace_id, project, bug_no)
);
CREATE INDEX IF NOT EXISTS app_defect_registry_status ON app_defect_registry(workspace_id, project, status);

-- One row per defect per run that could have seen it: the evidence behind every status change.
CREATE TABLE IF NOT EXISTS app_defect_observations (
  workspace_id  text NOT NULL,
  project       text NOT NULL,
  fingerprint   text NOT NULL,
  session_id    text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  observed_at   timestamptz NOT NULL DEFAULT now(),
  seen          boolean NOT NULL,
  covered       boolean NOT NULL,
  confidence    text,
  status        text NOT NULL,
  status_reason text,
  severity      text,
  defect_ids    jsonb NOT NULL DEFAULT '[]'::jsonb,    -- the run's raw defects (D3, grid-chromium-phone-2, …) behind it
  pages         jsonb NOT NULL DEFAULT '[]'::jsonb,
  scan_profile  text,
  PRIMARY KEY (workspace_id, project, fingerprint, session_id),
  FOREIGN KEY (workspace_id, project, fingerprint) REFERENCES app_defect_registry(workspace_id, project, fingerprint) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS app_defect_observations_session ON app_defect_observations(session_id);
