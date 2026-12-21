ALTER TABLE patient_investigation_requests
  DROP CONSTRAINT IF EXISTS patient_investigation_requests_status_check;

ALTER TABLE patient_investigation_requests
  ADD CONSTRAINT patient_investigation_requests_status_check
  CHECK (status IN ('requested','in_progress','result_ready','completed','cancelled'));
