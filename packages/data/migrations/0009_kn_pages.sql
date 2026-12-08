-- WICE: what each page of a site held the last time it was inspected (its fingerprint, its inventory, the results of its
-- test cases). A later run that finds the same fingerprint reuses the inventory instead of inspecting the page again,
-- and only changed pages get new inspections and test cases.
CREATE TABLE IF NOT EXISTS app_kn_pages (
  workspace_id text NOT NULL DEFAULT '',
  domain       text NOT NULL,
  path         text NOT NULL,
  page_id      text NOT NULL,
  fingerprint  text NOT NULL,
  inventory    jsonb NOT NULL,
  results      jsonb,
  run_id       text,
  updated_at   timestamptz NOT NULL,
  PRIMARY KEY (workspace_id, domain, path)
);
