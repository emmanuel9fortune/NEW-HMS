ALTER TABLE patient_investigation_requests
  ADD COLUMN result_text TEXT NOT NULL DEFAULT '',
  ADD COLUMN result_attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN result_uploaded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN result_uploaded_at TIMESTAMPTZ;

ALTER TABLE mongo_patient_requests
  ADD COLUMN result_text TEXT NOT NULL DEFAULT '',
  ADD COLUMN result_attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN result_uploaded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN result_uploaded_at TIMESTAMPTZ;
