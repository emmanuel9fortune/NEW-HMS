CREATE TABLE patient_vitals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL,
  source_document_mongo_id CHAR(24),
  source_entry_mongo_id CHAR(24) UNIQUE,
  recorded_at_text TEXT NOT NULL DEFAULT '',
  blood_pressure VARCHAR(120) NOT NULL DEFAULT '',
  pulse NUMERIC(12,3),
  temperature NUMERIC(12,3),
  height NUMERIC(12,3),
  weight NUMERIC(12,3),
  bmi NUMERIC(12,3),
  spo NUMERIC(12,3),
  oxygen NUMERIC(12,3),
  respiratory NUMERIC(12,3),
  rbs NUMERIC(12,3),
  staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  staff_mongo_id VARCHAR(64) NOT NULL DEFAULT '',
  staff_name_snapshot VARCHAR(180) NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_vitals_patient_idx ON patient_vitals(patient_id,created_at DESC);
CREATE INDEX patient_vitals_patient_mongo_idx ON patient_vitals(patient_mongo_id);
