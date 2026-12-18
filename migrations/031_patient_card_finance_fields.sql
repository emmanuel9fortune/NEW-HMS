ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS discount_amount_ngn NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount_ngn >= 0),
  ADD COLUMN IF NOT EXISTS consultation_bill_service_id UUID REFERENCES billable_services(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS procedure_fee_ngn NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (procedure_fee_ngn >= 0);
