-- Preserve imported stock snapshots and their OFM source ids for safe reruns.
ALTER TABLE drug_batches ALTER COLUMN expiry_date DROP NOT NULL;

ALTER TABLE consumable_batches
  ADD COLUMN expiry_date DATE,
  ADD COLUMN purchase_cost_per_base NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (purchase_cost_per_base >= 0),
  ADD COLUMN sale_price_per_base NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (sale_price_per_base >= 0);

ALTER TABLE drug_batches DROP CONSTRAINT drug_batches_quantity_check;
ALTER TABLE drug_batches ADD CONSTRAINT drug_batches_quantity_check CHECK (quantity >= 0);
ALTER TABLE consumable_batches DROP CONSTRAINT consumable_batches_quantity_check;
ALTER TABLE consumable_batches ADD CONSTRAINT consumable_batches_quantity_check CHECK (quantity >= 0);
ALTER TABLE consumable_batches DROP CONSTRAINT consumable_batches_base_quantity_check;
ALTER TABLE consumable_batches ADD CONSTRAINT consumable_batches_base_quantity_check CHECK (base_quantity >= 0);

CREATE TABLE ofm_imported_records (
  mongo_id CHAR(24) PRIMARY KEY,
  inventory_type VARCHAR(16) NOT NULL CHECK (inventory_type IN ('drug', 'consumable')),
  postgres_record_id UUID NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
