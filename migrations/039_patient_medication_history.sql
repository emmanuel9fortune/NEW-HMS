CREATE TABLE patient_medications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL DEFAULT '',
  source_document_mongo_id CHAR(24),
  source_entry_mongo_id CHAR(24) NOT NULL UNIQUE,
  time_stamp TEXT NOT NULL DEFAULT '',
  medication TEXT NOT NULL DEFAULT '',
  dosage TEXT NOT NULL DEFAULT '',
  route TEXT NOT NULL DEFAULT '',
  oxygen TEXT NOT NULL DEFAULT '',
  staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  staff_reference VARCHAR(120) NOT NULL DEFAULT '',
  staff_name_snapshot VARCHAR(180) NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_medications_patient_idx ON patient_medications(patient_id,created_at DESC);
CREATE INDEX patient_medications_patient_mongo_idx ON patient_medications(patient_mongo_id);
