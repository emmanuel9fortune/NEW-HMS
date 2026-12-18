ALTER TABLE ofm_imported_records
  DROP CONSTRAINT ofm_imported_records_inventory_type_check;
ALTER TABLE ofm_imported_records
  ADD CONSTRAINT ofm_imported_records_inventory_type_check
  CHECK (inventory_type IN ('drug', 'consumable', 'utility'));

ALTER TABLE utility_catalog
  ADD COLUMN source_batch_number VARCHAR(100),
  ADD COLUMN expiry_date DATE,
  ADD COLUMN purchase_cost_per_unit NUMERIC(16,6) CHECK (purchase_cost_per_unit >= 0),
  ADD COLUMN sale_price_per_unit NUMERIC(16,6) CHECK (sale_price_per_unit >= 0);
