ALTER TABLE drug_catalog ADD COLUMN is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE drug_batches ADD COLUMN is_demo BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE drug_stock_movements ADD COLUMN is_demo BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX drug_batches_demo_idx ON drug_batches (is_demo, expiry_date);
CREATE INDEX drug_movements_demo_idx ON drug_stock_movements (is_demo, occurred_at DESC);
