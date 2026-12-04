-- Scope allowlist: the sites a workspace may test, each confirmed by an owner or admin who owns the site or has the
-- owner's written permission. Runs (and the OWASP ZAP scan they include) only start against these hosts.
CREATE TABLE IF NOT EXISTS app_scope_domains (
  workspace_id  text NOT NULL REFERENCES app_workspaces(id) ON DELETE CASCADE,
  host          text NOT NULL,                         -- lower case, "www." stripped (www.shop.com and shop.com are one site)
  confirmed_by  text REFERENCES app_users(id) ON DELETE SET NULL,
  confirmed_at  timestamptz NOT NULL DEFAULT now(),
  source        text NOT NULL CHECK (source IN ('intake','settings','backfill')),
  note          text,
  PRIMARY KEY (workspace_id, host)
);

-- Backfill: sites a workspace already planned tests for were confirmed in the intake chat at the time.
INSERT INTO app_scope_domains (workspace_id, host, confirmed_by, confirmed_at, source, note)
SELECT DISTINCT ON (s.workspace_id, h.host) s.workspace_id, h.host, s.created_by, s.created_at, 'backfill', 'confirmed in the intake chat before the allowlist existed'
  FROM app_test_sessions s,
       LATERAL (SELECT regexp_replace(lower(coalesce(substring(s.target_url from '^[a-zA-Z]+://([^/:?#]+)'), s.target_url)), '^www\.', '') AS host) h
 WHERE s.intake ? 'plan'
 ORDER BY s.workspace_id, h.host, s.created_at
ON CONFLICT DO NOTHING;
