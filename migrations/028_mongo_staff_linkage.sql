ALTER TABLE staff
  ADD COLUMN IF NOT EXISTS mongo_id CHAR(24),
  ADD COLUMN IF NOT EXISTS mongo_source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS job_title VARCHAR(160);

ALTER TABLE staff
  ALTER COLUMN passkey_lookup DROP NOT NULL,
  ALTER COLUMN passkey_hash DROP NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS staff_mongo_id_unique
  ON staff(mongo_id) WHERE mongo_id IS NOT NULL;
