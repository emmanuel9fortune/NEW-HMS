CREATE TABLE patient_urine_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL DEFAULT '',
  source_document_mongo_id CHAR(24),
  source_entry_mongo_id CHAR(24) NOT NULL UNIQUE,
  recorded_at_text TEXT NOT NULL DEFAULT '',
  input TEXT NOT NULL DEFAULT '',
  output TEXT NOT NULL DEFAULT '',
  sign TEXT NOT NULL DEFAULT '',
  remark TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_urine_records_patient_idx ON patient_urine_records(patient_id,created_at DESC);
CREATE INDEX patient_urine_records_patient_mongo_idx ON patient_urine_records(patient_mongo_id);
