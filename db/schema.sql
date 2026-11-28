CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS runs (
  run_id       text PRIMARY KEY,
  project      text NOT NULL,
  target       text NOT NULL,
  commit_sha   text NOT NULL,
  started      timestamptz NOT NULL,
  finished     timestamptz NOT NULL,
  environment  text NOT NULL,
  executed     jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_project_started ON runs(project, started);

CREATE TABLE IF NOT EXISTS findings (
  id          bigserial PRIMARY KEY,
  run_id      text NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  project     text NOT NULL,           -- tenant/project isolation: every query filters on this
  fingerprint text NOT NULL,
  test_name   text NOT NULL,
  summary     text NOT NULL,
  data        jsonb NOT NULL,           -- full finding record (shared schema)
  embedding   vector(128) NOT NULL      -- must equal EMBED_DIM in orchestrator/src/memory.ts
);
CREATE INDEX IF NOT EXISTS findings_project_fp ON findings(project, fingerprint);
CREATE INDEX IF NOT EXISTS findings_embedding ON findings USING hnsw (embedding vector_cosine_ops);
-- Defect status (open/resolved/regressed) and fix commits are derived from runs by computeDefects():
-- resolved only when a LATER run executed the same test and it passed.
