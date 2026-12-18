CREATE TABLE app_settings (
  singleton_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
  app_name VARCHAR(80) NOT NULL DEFAULT 'Carepoint',
  primary_color CHAR(7) NOT NULL DEFAULT '#276e61' CHECK (primary_color ~ '^#[0-9A-Fa-f]{6}$'),
  logo_data_url TEXT,
  updated_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO app_settings(singleton_id) VALUES(1) ON CONFLICT DO NOTHING;

CREATE TABLE data_migration_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  migration_key VARCHAR(80) NOT NULL,
  status VARCHAR(16) NOT NULL CHECK (status IN ('running','completed','partial','failed')),
  details JSONB NOT NULL DEFAULT '[]'::jsonb,
  error TEXT,
  started_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX data_migration_runs_started_at_idx ON data_migration_runs(started_at DESC);
