ALTER TABLE drug_batches
  ADD COLUMN remaining_quantity NUMERIC(18,6),
  ADD COLUMN purchase_cost_per_base NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (purchase_cost_per_base >= 0),
  ADD COLUMN sale_price_per_base NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (sale_price_per_base >= 0);
UPDATE drug_batches SET remaining_quantity = base_quantity;
ALTER TABLE drug_batches ALTER COLUMN remaining_quantity SET NOT NULL;
ALTER TABLE drug_batches ADD CONSTRAINT drug_batches_remaining_check
  CHECK (remaining_quantity >= 0 AND remaining_quantity <= base_quantity);

CREATE TABLE drug_stock_movements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_id UUID NOT NULL REFERENCES drug_catalog(id) ON DELETE RESTRICT,
  batch_id UUID NOT NULL REFERENCES drug_batches(id) ON DELETE RESTRICT,
  actor_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  movement_type VARCHAR(16) NOT NULL CHECK (movement_type IN ('received', 'sale', 'damaged', 'expired')),
  quantity_base NUMERIC(18,6) NOT NULL CHECK (quantity_base > 0),
  cost_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (cost_amount >= 0),
  revenue_amount NUMERIC(18,2) NOT NULL DEFAULT 0 CHECK (revenue_amount >= 0),
  profit_loss NUMERIC(18,2) NOT NULL DEFAULT 0,
  currency_code CHAR(3) NOT NULL DEFAULT 'NGN',
  notes VARCHAR(500) NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX drug_movements_date_idx ON drug_stock_movements (occurred_at DESC);
CREATE INDEX drug_movements_type_date_idx ON drug_stock_movements (movement_type, occurred_at DESC);
CREATE INDEX drug_movements_batch_idx ON drug_stock_movements (batch_id, occurred_at DESC);

INSERT INTO drug_stock_movements (drug_id, batch_id, actor_id, movement_type, quantity_base, currency_code, notes)
SELECT drug_id, id, created_by, 'received', base_quantity, 'NGN', 'Opening stock carried forward; historical purchase cost was not recorded'
FROM drug_batches;
