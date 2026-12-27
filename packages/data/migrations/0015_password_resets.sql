-- Forgotten passwords: at most one open link per person. Only the hash of its token is stored.
CREATE TABLE IF NOT EXISTS app_password_resets (
  user_id    text PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
