CREATE TABLE patient_lab_scan_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(24) NOT NULL,
  source_document_mongo_id VARCHAR(24),
  source_entry_mongo_id VARCHAR(24) NOT NULL UNIQUE,
  record_type VARCHAR(8) NOT NULL CHECK (record_type IN ('lab','scan')),
  outer_date TEXT NOT NULL DEFAULT '',
  time_stamp TEXT NOT NULL DEFAULT '',
  oid TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  request TEXT NOT NULL DEFAULT '',
  results TEXT NOT NULL DEFAULT '',
  doctor_id TEXT NOT NULL DEFAULT '',
  scan_id TEXT NOT NULL DEFAULT '',
  test_name TEXT NOT NULL DEFAULT '',
  photo1 TEXT NOT NULL DEFAULT '',
  photo2 TEXT NOT NULL DEFAULT '',
  photo3 TEXT NOT NULL DEFAULT '',
  photo4 TEXT NOT NULL DEFAULT '',
  photo5 TEXT NOT NULL DEFAULT '',
  photo6 TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX patient_lab_scan_records_patient_type_date_idx
  ON patient_lab_scan_records(patient_id,record_type,created_at DESC);
CREATE INDEX patient_lab_scan_records_mongo_patient_idx
  ON patient_lab_scan_records(patient_mongo_id,record_type);
