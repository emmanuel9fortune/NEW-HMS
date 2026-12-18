ALTER TABLE app_settings
  ADD COLUMN IF NOT EXISTS sidebar_color CHAR(7) NOT NULL DEFAULT '#102f35'
  CHECK (sidebar_color ~ '^#[0-9A-Fa-f]{6}$');
