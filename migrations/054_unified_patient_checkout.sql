ALTER TABLE patient_charges
  ADD COLUMN payment_status VARCHAR(16) NOT NULL DEFAULT 'legacy'
    CHECK (payment_status IN ('legacy','unpaid','paid','waived','refunded'));
ALTER TABLE patient_charges ALTER COLUMN payment_status SET DEFAULT 'unpaid';

CREATE TABLE patient_charge_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_id UUID NOT NULL UNIQUE REFERENCES patient_charges(id) ON DELETE RESTRICT,
  amount_ngn NUMERIC(14,2) NOT NULL CHECK (amount_ngn >= 0),
  payment_method VARCHAR(40) NOT NULL,
  reference VARCHAR(120) NOT NULL DEFAULT '',
  received_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX patient_charges_checkout_idx ON patient_charges(payment_status,created_at DESC) WHERE payment_status='unpaid';
