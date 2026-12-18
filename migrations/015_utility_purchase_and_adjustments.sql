ALTER TABLE utility_catalog
  ADD COLUMN purchase_cost_per_unit NUMERIC(16,6) CHECK (purchase_cost_per_unit >= 0);

ALTER TABLE utility_stock_movements
  DROP CONSTRAINT utility_stock_movements_quantity_check;
ALTER TABLE utility_stock_movements
  ADD CONSTRAINT utility_stock_movements_quantity_check CHECK (quantity <> 0);
