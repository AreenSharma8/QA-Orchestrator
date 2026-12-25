-- Defect identity v2 (packages/core/src/defect-identity.ts): the structured identity of each defect and its SHA-256
-- fingerprint. Rows created before v2 keep their key (`fingerprint`, the v1 SHA-1) and BUG number; the registry finds
-- them through the v1 fingerprint of the same identity and fills `fingerprint_v2` and `identity` on the next sighting
-- (or with scripts/identity-backfill.ts). New rows use the v2 fingerprint as their key.
ALTER TABLE app_defect_registry ADD COLUMN IF NOT EXISTS fingerprint_v2 text;
ALTER TABLE app_defect_registry ADD COLUMN IF NOT EXISTS identity jsonb;
CREATE UNIQUE INDEX IF NOT EXISTS app_defect_registry_fp2 ON app_defect_registry(workspace_id, project, fingerprint_v2) WHERE fingerprint_v2 IS NOT NULL;

-- Defect history (packages/core/src/lifecycle.ts): one row per change, with its reason, run and evidence.
CREATE TABLE IF NOT EXISTS app_defect_events (
  id            bigserial PRIMARY KEY,
  workspace_id  text NOT NULL,
  project       text NOT NULL,
  fingerprint   text NOT NULL,                       -- the registry row's key
  kind          text NOT NULL,                       -- created, status, identity_upgraded, manual
  from_status   text,
  to_status     text NOT NULL,
  reason        text NOT NULL,
  session_id    text,                                -- the run that caused it (null for a person's change)
  evidence      jsonb NOT NULL DEFAULT '[]'::jsonb,  -- the run's raw defect ids behind it
  at            timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, project, fingerprint) REFERENCES app_defect_registry(workspace_id, project, fingerprint) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS app_defect_events_defect ON app_defect_events(workspace_id, project, fingerprint, at);
-- Idempotent per run: reconciling the same run twice records each change once.
CREATE UNIQUE INDEX IF NOT EXISTS app_defect_events_once ON app_defect_events(workspace_id, project, fingerprint, session_id, kind) WHERE session_id IS NOT NULL;
