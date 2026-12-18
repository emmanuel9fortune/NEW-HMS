ALTER TABLE diagnosis_catalog ADD COLUMN source_mongo_id CHAR(24);
CREATE UNIQUE INDEX diagnosis_catalog_source_mongo_id_uq
  ON diagnosis_catalog(source_mongo_id) WHERE source_mongo_id IS NOT NULL;

ALTER TABLE clinical_catalog_items ADD COLUMN source_mongo_id CHAR(24);
CREATE UNIQUE INDEX clinical_catalog_source_mongo_id_uq
  ON clinical_catalog_items(source_mongo_id) WHERE source_mongo_id IS NOT NULL;
