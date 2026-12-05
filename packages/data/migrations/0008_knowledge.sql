-- Knowledge store of the explore engine (explore step 5): what each run did and found, and what it learnt.
-- workspace_id is the web app's workspace, or '' for command-line runs that name none (no foreign key for that reason).
-- The same tables exist in the SQLite file used by command-line runs without DATABASE_URL (packages/data/src/knowledge.ts).

-- One exploration.
CREATE TABLE IF NOT EXISTS app_kn_runs (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL DEFAULT '',
  domain       text NOT NULL,
  start_url    text NOT NULL,
  playbooks    jsonb NOT NULL DEFAULT '[]',
  seed         bigint,
  locale       text,
  started_at   timestamptz NOT NULL,
  ms           integer NOT NULL,
  states       integer NOT NULL,
  actions      integer NOT NULL,
  coverage     real NOT NULL,
  findings     integer NOT NULL,
  stopped      text NOT NULL
);
CREATE INDEX IF NOT EXISTS app_kn_runs_site ON app_kn_runs(workspace_id, domain, started_at DESC);

-- Page states reached by a run (nodes of its graph).
CREATE TABLE IF NOT EXISTS app_kn_states (
  run_id   text NOT NULL REFERENCES app_kn_runs(id) ON DELETE CASCADE,
  state_id text NOT NULL,
  url      text NOT NULL,
  norm_url text NOT NULL,
  title    text NOT NULL DEFAULT '',
  depth    integer NOT NULL,
  PRIMARY KEY (run_id, state_id)
);

-- Actions of a run (edges): element, intent, what was filled, what happened, whether every check passed.
CREATE TABLE IF NOT EXISTS app_kn_steps (
  run_id        text NOT NULL REFERENCES app_kn_runs(id) ON DELETE CASCADE,
  step          integer NOT NULL,
  from_state    text NOT NULL,
  to_state      text NOT NULL,
  element_key   text NOT NULL,
  element_id    text NOT NULL,
  element_name  text NOT NULL DEFAULT '',
  role          text NOT NULL DEFAULT '',
  intent        text,
  intent_source text,
  action        text NOT NULL,
  status        text NOT NULL,
  fills         jsonb,
  outcome       jsonb,
  passed        boolean NOT NULL,
  PRIMARY KEY (run_id, step)
);

-- Every check run after an action.
CREATE TABLE IF NOT EXISTS app_kn_assertions (
  run_id   text NOT NULL REFERENCES app_kn_runs(id) ON DELETE CASCADE,
  step     integer NOT NULL,
  playbook text NOT NULL,
  check_id text NOT NULL,
  pass     boolean NOT NULL,
  expected text NOT NULL DEFAULT '',
  actual   text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS app_kn_assertions_run ON app_kn_assertions(run_id, step);

-- Failed checks and absent capabilities.
CREATE TABLE IF NOT EXISTS app_kn_findings (
  run_id       text NOT NULL REFERENCES app_kn_runs(id) ON DELETE CASCADE,
  kind         text NOT NULL,
  playbook     text NOT NULL,
  check_id     text NOT NULL,
  step         integer,
  element_id   text,
  element_name text,
  expected     text,
  actual       text,
  url          text,
  screenshot   text
);
CREATE INDEX IF NOT EXISTS app_kn_findings_run ON app_kn_findings(run_id);

-- Labels learnt per site and element. Only "verified" (an action on the element passed every check) and "human"
-- (a person's correction) are reused by later runs; "llm_unverified" is kept for review and never reused.
CREATE TABLE IF NOT EXISTS app_kn_labels (
  workspace_id     text NOT NULL DEFAULT '',
  domain           text NOT NULL,
  element_key      text NOT NULL,
  intent           text NOT NULL,
  confidence       real NOT NULL DEFAULT 0,
  source           text NOT NULL CHECK (source IN ('verified', 'human', 'llm_unverified')),
  state_fp         text,
  name             text NOT NULL DEFAULT '',
  role             text NOT NULL DEFAULT '',
  tag              text NOT NULL DEFAULT '',
  href_path        text NOT NULL DEFAULT '',
  region           text NOT NULL DEFAULT '',
  verified_runs    integer NOT NULL DEFAULT 0,
  last_verified_at timestamptz,
  updated_at       timestamptz NOT NULL,
  updated_by       text,
  PRIMARY KEY (workspace_id, domain, element_key)
);

-- Every correction a person made, kept even when the label changes again.
CREATE TABLE IF NOT EXISTS app_kn_corrections (
  workspace_id text NOT NULL DEFAULT '',
  domain       text NOT NULL,
  element_key  text NOT NULL,
  old_intent   text,
  intent       text NOT NULL,
  by           text NOT NULL,
  note         text,
  at           timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS app_kn_corrections_site ON app_kn_corrections(workspace_id, domain, at DESC);
