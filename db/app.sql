-- Web application (workspace UI): users, workspaces, sessions, SSO, vault, intake sessions.
CREATE TABLE IF NOT EXISTS app_users (
  id            text PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  name          text NOT NULL,
  password_hash text,                      -- null for SSO-only users
  sso_issuer    text,
  sso_subject   text,
  active        boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sso_issuer, sso_subject)
);
CREATE TABLE IF NOT EXISTS app_workspaces (
  id         text PRIMARY KEY,
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_memberships (
  user_id      text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('owner','admin','member')),
  PRIMARY KEY (user_id, workspace_id)
);
CREATE TABLE IF NOT EXISTS app_auth_sessions (
  token_hash   text PRIMARY KEY,           -- sha256 of the cookie value; the raw token is never stored
  user_id      text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  workspace_id text REFERENCES app_workspaces(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS app_oidc_states (
  state         text PRIMARY KEY,
  nonce         text NOT NULL,
  code_verifier text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);
-- Encrypted credential vault (AES-256-GCM; key from QA_VAULT_KEY, never stored here).
CREATE TABLE IF NOT EXISTS app_vault (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  name         text NOT NULL,
  kind         text NOT NULL,              -- username | password | token | other
  iv           text NOT NULL,
  ciphertext   text NOT NULL,
  tag          text NOT NULL,
  hint         text NOT NULL,              -- masked preview, e.g. "a•••@g•••.com"
  created_by   text REFERENCES app_users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, name)
);
-- Test sessions created from the conversational intake.
CREATE TABLE IF NOT EXISTS app_test_sessions (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  created_by   text REFERENCES app_users(id) ON DELETE SET NULL,
  target_url   text NOT NULL,
  state        text NOT NULL,              -- idle | clarifying | ready | queued | running | defect_detected | completed | failed
  intake       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS app_messages (
  id         bigserial PRIMARY KEY,
  session_id text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  role       text NOT NULL CHECK (role IN ('ai','user','system')),
  body       jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS app_messages_session ON app_messages(session_id, id);
CREATE TABLE IF NOT EXISTS app_audit (
  id           bigserial PRIMARY KEY,
  workspace_id text,
  user_id      text,
  action       text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  at           timestamptz NOT NULL DEFAULT now()
);
-- Week 2: run results per session and per-workspace settings (browser profile).
ALTER TABLE app_test_sessions ADD COLUMN IF NOT EXISTS run jsonb;
CREATE TABLE IF NOT EXISTS app_settings (
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  key          text NOT NULL,
  value        jsonb NOT NULL,
  PRIMARY KEY (workspace_id, key)
);
-- Week 4: Jira bug-report drafts and the exported-tickets log.
CREATE TABLE IF NOT EXISTS app_drafts (
  id           text PRIMARY KEY,
  workspace_id text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  session_id   text NOT NULL REFERENCES app_test_sessions(id) ON DELETE CASCADE,
  defect_id    text NOT NULL,
  summary      text NOT NULL,
  description  text NOT NULL,              -- plain text with "## " headings; converted to Atlassian Document Format on push
  priority     text NOT NULL,
  labels       jsonb NOT NULL DEFAULT '[]'::jsonb,
  attach_png   boolean NOT NULL DEFAULT true,
  attach_har   boolean NOT NULL DEFAULT true,
  status       text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','exported','failed')),
  jira_key     text,
  jira_url     text,
  error        text,
  exported_by  text REFERENCES app_users(id) ON DELETE SET NULL,
  exported_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, defect_id)
);
-- Report format v2: a readable issue ID per workspace (QA-<year>-<0000>) and the root-cause analysis used in the report.
ALTER TABLE app_drafts ADD COLUMN IF NOT EXISTS issue_no integer;
ALTER TABLE app_drafts ADD COLUMN IF NOT EXISTS rca jsonb;
-- PDF reports: when a draft was last saved as a PDF (the PDF itself is kept in the run folder).
ALTER TABLE app_drafts ADD COLUMN IF NOT EXISTS pdf_at timestamptz;
