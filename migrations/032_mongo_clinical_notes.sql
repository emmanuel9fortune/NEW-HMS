CREATE TABLE patient_clinical_notes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL,
  doctor_staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  doctor_mongo_id VARCHAR(64) NOT NULL DEFAULT '',
  doctor_name_snapshot VARCHAR(180) NOT NULL DEFAULT '',
  source_document_mongo_id CHAR(24),
  source_entry_mongo_id CHAR(24) UNIQUE,
  note_at TIMESTAMPTZ,
  diagnosis VARCHAR(500) NOT NULL DEFAULT '',
  note_text TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_clinical_notes_patient_idx ON patient_clinical_notes(patient_id,note_at DESC,created_at DESC);
CREATE INDEX patient_clinical_notes_patient_mongo_idx ON patient_clinical_notes(patient_mongo_id);
ALTER TABLE antenatal_package_prices
  ADD COLUMN IF NOT EXISTS source_mongo_id CHAR(24),
  ADD COLUMN IF NOT EXISTS source_legacy_id VARCHAR(120);
