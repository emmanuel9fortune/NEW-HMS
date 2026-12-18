ALTER TABLE patients
  ADD COLUMN mongo_id VARCHAR(64),
  ADD COLUMN mongo_data JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX patients_mongo_id_unique
  ON patients(mongo_id)
  WHERE mongo_id IS NOT NULL;
