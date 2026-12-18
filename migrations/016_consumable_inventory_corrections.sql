ALTER TABLE consumable_stock_movements
  DROP CONSTRAINT consumable_stock_movements_movement_type_check;
ALTER TABLE consumable_stock_movements
  ADD CONSTRAINT consumable_stock_movements_movement_type_check
  CHECK (movement_type IN ('received', 'issued', 'damaged', 'adjusted_in', 'adjusted_out'));
