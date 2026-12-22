CREATE TABLE checkout_debtor_bills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bill_type VARCHAR(20) NOT NULL CHECK(bill_type IN ('investigation','medication','consumable','utility','service')),
  bill_id UUID NOT NULL,
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  billing_patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  amount_ngn NUMERIC(14,2) NOT NULL CHECK(amount_ngn>=0),
  status VARCHAR(12) NOT NULL DEFAULT 'open' CHECK(status IN ('open','paid')),
  recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ,
  paid_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  payment_method VARCHAR(40),
  payment_reference VARCHAR(120),
  UNIQUE(bill_type,bill_id)
);
CREATE INDEX checkout_debtor_open_idx ON checkout_debtor_bills(created_at DESC) WHERE status='open';
CREATE INDEX checkout_debtor_patient_idx ON checkout_debtor_bills(patient_id,created_at DESC);
CREATE INDEX checkout_debtor_billing_patient_idx ON checkout_debtor_bills(billing_patient_id,created_at DESC);
