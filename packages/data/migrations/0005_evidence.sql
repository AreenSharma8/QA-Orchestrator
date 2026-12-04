-- Evidence in object storage (MinIO locally, S3 in production): one row per stored file of a run, with its retention.
CREATE TABLE IF NOT EXISTS app_evidence (
  run_id       text NOT NULL REFERENCES app_runs(id) ON DELETE CASCADE,
  session_id   text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  rel_path     text NOT NULL,                        -- path inside the run folder, e.g. shots/D1.png
  object_key   text,                                 -- null when the file was not stored (see skipped)
  size_bytes   bigint NOT NULL,
  sha256       text,
  content_type text NOT NULL,
  redacted     boolean NOT NULL DEFAULT false,       -- text files pass central redaction before upload
  skipped      text,                                 -- why a file was not stored (over the size limit ...)
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz,
  PRIMARY KEY (run_id, rel_path)
);
CREATE INDEX IF NOT EXISTS app_evidence_session ON app_evidence(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS app_evidence_expiry ON app_evidence(expires_at) WHERE object_key IS NOT NULL;
