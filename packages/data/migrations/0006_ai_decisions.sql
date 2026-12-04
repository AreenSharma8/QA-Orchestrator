-- Remembered AI agent decisions (Phase 5): the same goal on an identical page after the same steps reuses the decision
-- without a model call. Scoped to a workspace and site; old entries are removed by the janitor (QA_AI_CACHE_DAYS).
CREATE TABLE IF NOT EXISTS app_ai_decisions (
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  project      text NOT NULL,
  key          text NOT NULL,                       -- sha256 of goal, page (url, title, text, elements) and steps so far
  action       jsonb NOT NULL,
  element_desc text,
  model        text,
  hits         integer NOT NULL DEFAULT 0,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project, key)
);
CREATE INDEX IF NOT EXISTS app_ai_decisions_used ON app_ai_decisions(last_used_at);
