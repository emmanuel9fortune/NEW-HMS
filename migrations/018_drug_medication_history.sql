ALTER TABLE drug_batches
  ADD COLUMN depleted_at TIMESTAMPTZ;

CREATE TABLE drug_prescriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_id UUID NOT NULL REFERENCES drug_catalog(id) ON DELETE RESTRICT,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_name VARCHAR(180) NOT NULL,
  prescribed_by UUID NOT NULL REFERENCES staff(id) ON DELETE RESTRICT,
  prescribed_quantity NUMERIC(14,3) NOT NULL CHECK (prescribed_quantity > 0),
  prescribed_unit VARCHAR(32) NOT NULL,
  quantity_base NUMERIC(18,6) NOT NULL CHECK (quantity_base > 0),
  dose VARCHAR(120) NOT NULL DEFAULT '',
  frequency VARCHAR(120) NOT NULL DEFAULT '',
  duration VARCHAR(80) NOT NULL DEFAULT '',
  notes VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active','completed','cancelled')),
  prescribed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX drug_prescriptions_drug_idx ON drug_prescriptions(drug_id,prescribed_at DESC);
CREATE INDEX drug_prescriptions_patient_idx ON drug_prescriptions(patient_id,prescribed_at DESC);

ALTER TABLE drug_stock_movements
  ADD COLUMN patient_name VARCHAR(180) NOT NULL DEFAULT '',
  ADD COLUMN prescription_id UUID REFERENCES drug_prescriptions(id) ON DELETE SET NULL;
CREATE INDEX drug_movements_prescription_idx ON drug_stock_movements(prescription_id,occurred_at DESC);
