CREATE TABLE consumable_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(160) NOT NULL,
  description VARCHAR(300) NOT NULL DEFAULT '',
  base_unit VARCHAR(32) NOT NULL,
  low_stock_threshold NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (low_stock_threshold >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX consumable_catalog_identity_idx ON consumable_catalog (lower(name), lower(base_unit));

CREATE TABLE consumable_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  consumable_id UUID NOT NULL REFERENCES consumable_catalog(id) ON DELETE CASCADE,
  unit_name VARCHAR(32) NOT NULL,
  factor_to_base NUMERIC(18,6) NOT NULL CHECK (factor_to_base > 0),
  is_base BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX consumable_units_name_idx ON consumable_units (consumable_id, lower(unit_name));

CREATE TABLE consumable_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  consumable_id UUID NOT NULL REFERENCES consumable_catalog(id) ON DELETE RESTRICT,
  batch_number VARCHAR(100) NOT NULL,
  quantity NUMERIC(14,3) NOT NULL CHECK (quantity > 0),
  received_unit_id UUID NOT NULL REFERENCES consumable_units(id) ON DELETE RESTRICT,
  base_quantity NUMERIC(18,6) NOT NULL CHECK (base_quantity > 0),
  remaining_quantity NUMERIC(18,6) NOT NULL CHECK (remaining_quantity >= 0 AND remaining_quantity <= base_quantity),
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (consumable_id, batch_number)
);
CREATE INDEX consumable_batches_item_idx ON consumable_batches (consumable_id, created_at DESC);

CREATE TABLE consumable_stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  consumable_id UUID NOT NULL REFERENCES consumable_catalog(id) ON DELETE RESTRICT,
  batch_id UUID NOT NULL REFERENCES consumable_batches(id) ON DELETE RESTRICT,
  actor_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  movement_type VARCHAR(16) NOT NULL CHECK (movement_type IN ('received', 'issued', 'damaged')),
  quantity_base NUMERIC(18,6) NOT NULL CHECK (quantity_base > 0),
  notes VARCHAR(500) NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX consumable_movements_date_idx ON consumable_stock_movements (occurred_at DESC);
CREATE INDEX consumable_movements_batch_idx ON consumable_stock_movements (batch_id, occurred_at DESC);

INSERT INTO permissions (code, description) VALUES
  ('consumables:read', 'Search and view consumables inventory and stock alerts'),
  ('consumables:manage', 'Add consumables, receive batches, and record usage or damage')
ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description;
