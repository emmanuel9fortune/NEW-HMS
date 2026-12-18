ALTER TABLE utility_catalog
  DROP COLUMN source_batch_number,
  DROP COLUMN expiry_date,
  DROP COLUMN purchase_cost_per_unit,
  DROP COLUMN sale_price_per_unit;

UPDATE utility_stock_movements m
SET notes = 'Imported utility opening balance from OFM utils; source MongoDB id ' || i.mongo_id || '.'
FROM ofm_imported_records i
WHERE i.inventory_type = 'utility'
  AND i.postgres_record_id = m.utility_id
  AND m.notes LIKE 'Imported utility inventory snapshot from OFM utils;%';

UPDATE audit_events
SET details = details - 'sourceBatch' - 'sourceExpiry' - 'purchasePrice' - 'salePrice'
WHERE event_type = 'inventory.ofm_imported'
  AND target_type = 'utility_inventory';
