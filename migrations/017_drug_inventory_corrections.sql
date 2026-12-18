ALTER TABLE drug_stock_movements
  DROP CONSTRAINT drug_stock_movements_movement_type_check;
ALTER TABLE drug_stock_movements
  ADD CONSTRAINT drug_stock_movements_movement_type_check
  CHECK (movement_type IN ('received', 'sale', 'damaged', 'expired', 'adjusted_in', 'adjusted_out'));
