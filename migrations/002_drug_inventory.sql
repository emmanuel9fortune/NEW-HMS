CREATE TABLE drug_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(160) NOT NULL,
  generic_name VARCHAR(160) NOT NULL DEFAULT '',
  strength VARCHAR(80) NOT NULL DEFAULT '',
  dosage_form VARCHAR(80) NOT NULL,
  unit_of_measure VARCHAR(32) NOT NULL,
  manufacturer VARCHAR(160) NOT NULL DEFAULT '',
  low_stock_threshold NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (low_stock_threshold >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX drug_catalog_identity_idx ON drug_catalog
  (lower(name), lower(strength), lower(dosage_form), lower(unit_of_measure));

CREATE TABLE drug_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_id UUID NOT NULL REFERENCES drug_catalog(id) ON DELETE RESTRICT,
  batch_number VARCHAR(100) NOT NULL,
  quantity NUMERIC(14,3) NOT NULL CHECK (quantity >= 0),
  expiry_date DATE NOT NULL,
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (drug_id, batch_number)
);
CREATE INDEX drug_batches_expiry_idx ON drug_batches (expiry_date);
CREATE INDEX drug_batches_drug_idx ON drug_batches (drug_id);

INSERT INTO permissions (code, description) VALUES
  ('drugs:read', 'Search and view drug inventory and expiry status'),
  ('drugs:manage', 'Add drugs and record stock batches')
ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description;
