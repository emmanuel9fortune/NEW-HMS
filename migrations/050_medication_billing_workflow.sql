ALTER TABLE drug_prescriptions
  ADD COLUMN patient_status_at_prescription VARCHAR(16) NOT NULL DEFAULT 'outpatient'
    CHECK (patient_status_at_prescription IN ('inpatient','outpatient','emergency')),
  ADD COLUMN workflow_status VARCHAR(24) NOT NULL DEFAULT 'legacy'
    CHECK (workflow_status IN ('legacy','awaiting_cashier','pharmacy_queue','dispensed','cancelled')),
  ADD COLUMN payment_status VARCHAR(20) NOT NULL DEFAULT 'not_billed'
    CHECK (payment_status IN ('not_billed','awaiting_payment','paid','waived')),
  ADD COLUMN bill_amount_ngn NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (bill_amount_ngn >= 0),
  ADD COLUMN cashier_approved_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN cashier_approved_at TIMESTAMPTZ,
  ADD COLUMN dispensed_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN dispensed_at TIMESTAMPTZ;

CREATE INDEX drug_prescriptions_workflow_idx
  ON drug_prescriptions(workflow_status,prescribed_at DESC)
  WHERE workflow_status IN ('awaiting_cashier','pharmacy_queue');
CREATE INDEX drug_prescriptions_checkout_idx
  ON drug_prescriptions(payment_status,prescribed_at DESC)
  WHERE payment_status='awaiting_payment';

CREATE TABLE drug_prescription_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prescription_id UUID NOT NULL UNIQUE REFERENCES drug_prescriptions(id) ON DELETE RESTRICT,
  amount_ngn NUMERIC(14,2) NOT NULL CHECK (amount_ngn >= 0),
  payment_method VARCHAR(40) NOT NULL,
  reference VARCHAR(120) NOT NULL DEFAULT '',
  received_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO permissions(code,description) VALUES
 ('medication_workflow:read','View prescriptions awaiting cashier approval and pharmacy dispensing'),
 ('medication_workflow:manage','Approve prescription bills and release prescriptions to pharmacy')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
