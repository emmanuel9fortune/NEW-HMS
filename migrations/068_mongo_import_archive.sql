CREATE TABLE IF NOT EXISTS mongo_import_archive (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_database TEXT NOT NULL DEFAULT 'ofm',
  source_collection TEXT NOT NULL,
  source_mongo_id TEXT NOT NULL,
  archive_reason TEXT NOT NULL DEFAULT 'raw source snapshot',
  source_document JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(source_database, source_collection, source_mongo_id)
);

CREATE INDEX IF NOT EXISTS mongo_import_archive_collection_idx
  ON mongo_import_archive(source_database, source_collection, source_mongo_id);
