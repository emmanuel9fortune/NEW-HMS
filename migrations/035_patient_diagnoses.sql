CREATE TABLE diagnosis_source_records (
  source_mongo_id CHAR(24) PRIMARY KEY,
  diagnosis_id UUID NOT NULL REFERENCES diagnosis_catalog(id) ON DELETE CASCADE,
  name VARCHAR(180) NOT NULL,
  source_type VARCHAR(80) NOT NULL DEFAULT '',
  timestamp_value NUMERIC(24,0),
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX diagnosis_source_name_idx ON diagnosis_source_records(lower(name));
CREATE TABLE patient_diagnoses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL,
  source_mongo_id CHAR(24) UNIQUE,
  name VARCHAR(180) NOT NULL,
  confirmation_type VARCHAR(80) NOT NULL DEFAULT '',
  timestamp_value NUMERIC(24,0),
  staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  staff_reference VARCHAR(120) NOT NULL DEFAULT '',
  staff_name_snapshot VARCHAR(180) NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_diagnoses_patient_idx ON patient_diagnoses(patient_id,timestamp_value DESC NULLS LAST,created_at DESC);
CREATE INDEX patient_diagnoses_patient_mongo_idx ON patient_diagnoses(patient_mongo_id);
