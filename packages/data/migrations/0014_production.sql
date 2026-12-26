-- Production readiness: idempotency keys, tickets whose creation is uncertain, and an index for paging through history.

-- One row per Idempotency-Key a signed-in user sent. "ref" is the id of what the first request made (a session, a draft);
-- a repeat of the same request answers with that record instead of doing the work again.
CREATE TABLE IF NOT EXISTS app_idempotency (
  user_id    text NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  key        text NOT NULL,
  request    text NOT NULL,          -- hash of method, address and body: the same key for something else is refused
  ref        text,                   -- NULL while the first request is still being processed
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
CREATE INDEX IF NOT EXISTS app_idempotency_created ON app_idempotency(created_at);

-- True from the moment a ticket is sent to Jira until Jira's answer is known. A push that finds it set looks for the
-- ticket in Jira first: the earlier attempt may have created it before the connection was lost.
ALTER TABLE app_drafts ADD COLUMN IF NOT EXISTS push_unsure boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS app_test_sessions_page ON app_test_sessions(workspace_id, created_at DESC, id DESC);
