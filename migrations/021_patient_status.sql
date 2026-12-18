ALTER TABLE patients
  ADD COLUMN patient_status VARCHAR(16) NOT NULL DEFAULT 'outpatient'
  CHECK (patient_status IN ('inpatient','emergency','outpatient'));

UPDATE patients
SET patient_status = CASE lower(btrim(COALESCE(mongo_data->>'status','')))
  WHEN 'admitted' THEN 'inpatient'
  WHEN 'emergency' THEN 'emergency'
  ELSE 'outpatient'
END;
