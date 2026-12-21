ALTER TABLE investigation_orders
  ADD COLUMN idempotency_key UUID NOT NULL DEFAULT gen_random_uuid();
CREATE UNIQUE INDEX investigation_orders_idempotency_key_idx
  ON investigation_orders(idempotency_key);
