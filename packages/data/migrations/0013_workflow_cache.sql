-- The workflow cache (packages/core/src/workflows.ts): tasks the AI agent finished on a site, as semantic steps
-- (role + accessible name; values as {{templates}}, never secrets), replayed by later runs without a model call and
-- re-learned by the AI when the site changed. Entries unused for QA_AI_CACHE_DAYS are removed by the janitor.
CREATE TABLE IF NOT EXISTS app_workflow_cache (
  workspace_id  text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  project       text NOT NULL,                       -- the site's host
  signature     text NOT NULL,                       -- sha256 of site, starting route, goal kind and normalised goal text
  quest         text NOT NULL,                       -- login, signup, logout, profile, checkout, task
  entry         jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project, signature)
);
