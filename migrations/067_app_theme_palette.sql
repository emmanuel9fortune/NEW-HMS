ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS theme_colors JSONB NOT NULL DEFAULT '{}'::jsonb;

UPDATE app_settings
SET theme_colors = '{}'::jsonb
WHERE theme_colors IS NULL;
