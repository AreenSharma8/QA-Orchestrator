-- The testing modules a run executed: runs are comparable only with the same modules and scan profile.
ALTER TABLE app_defect_observations ADD COLUMN IF NOT EXISTS modules jsonb;
