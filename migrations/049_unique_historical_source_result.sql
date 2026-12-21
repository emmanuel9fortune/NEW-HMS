CREATE UNIQUE INDEX patient_lab_scan_records_source_result_uidx
  ON patient_lab_scan_records(source_database, source_collection, source_result_mongo_id)
  WHERE source_result_mongo_id IS NOT NULL;
