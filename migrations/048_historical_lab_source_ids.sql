ALTER TABLE patient_lab_scan_records
  ALTER COLUMN oid DROP NOT NULL;

ALTER TABLE patient_lab_scan_records
  ADD COLUMN source_result_mongo_id VARCHAR(24),
  ADD COLUMN source_database TEXT NOT NULL DEFAULT 'ofm',
  ADD COLUMN source_collection TEXT NOT NULL DEFAULT '';

UPDATE patient_lab_scan_records
SET source_collection = CASE record_type WHEN 'lab' THEN 'labs' ELSE 'scans' END
WHERE source_collection = '';

CREATE INDEX patient_lab_scan_records_source_result_idx
  ON patient_lab_scan_records(source_database, source_collection, source_result_mongo_id)
  WHERE source_result_mongo_id IS NOT NULL;
