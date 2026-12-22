CREATE TABLE transaction_bill_deletions (
  record_ref VARCHAR(120) PRIMARY KEY,
  reason VARCHAR(1000) NOT NULL CHECK (length(btrim(reason)) > 0),
  deleted_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX transaction_bill_deletions_deleted_at_idx
  ON transaction_bill_deletions(deleted_at DESC);
