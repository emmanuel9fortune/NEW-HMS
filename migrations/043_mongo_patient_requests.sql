CREATE TABLE mongo_patient_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id TEXT NOT NULL DEFAULT '',
  staff_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  staff_reference TEXT NOT NULL DEFAULT '',
  staff_name_snapshot TEXT NOT NULL DEFAULT '',
  mongo_document_id TEXT NOT NULL DEFAULT '',
  mongo_oid TEXT NOT NULL DEFAULT '',
  source_key VARCHAR(24) NOT NULL UNIQUE,
  requests TEXT NOT NULL DEFAULT '',
  time_stamp TEXT NOT NULL DEFAULT '',
  request_type TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX mongo_patient_requests_patient_time_idx
  ON mongo_patient_requests(patient_id,created_at DESC);
CREATE INDEX mongo_patient_requests_uid_idx
  ON mongo_patient_requests(patient_mongo_id);
