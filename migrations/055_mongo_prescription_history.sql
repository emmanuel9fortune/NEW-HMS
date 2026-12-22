CREATE TABLE mongo_prescription_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_mongo_id CHAR(24) NOT NULL UNIQUE,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64) NOT NULL DEFAULT '',
  instruction JSONB NOT NULL DEFAULT '[]'::jsonb,
  doctor_id UUID REFERENCES staff(id) ON DELETE SET NULL,
  doctor_reference VARCHAR(120) NOT NULL DEFAULT '',
  time_stamp TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  tag TEXT NOT NULL DEFAULT '',
  flag TEXT NOT NULL DEFAULT '',
  oid TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX mongo_prescription_records_patient_idx
  ON mongo_prescription_records(patient_id, time_stamp DESC, source_mongo_id DESC);
CREATE INDEX mongo_prescription_records_patient_mongo_idx
  ON mongo_prescription_records(patient_mongo_id);

CREATE TABLE mongo_prescription_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prescription_record_id UUID NOT NULL REFERENCES mongo_prescription_records(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  source_entry_key CHAR(24) NOT NULL,
  source_entry_mongo_id VARCHAR(64),
  drugs TEXT NOT NULL DEFAULT '',
  quantity NUMERIC(18,6),
  price NUMERIC(18,6),
  days NUMERIC(18,6),
  days_on NUMERIC(18,6),
  dosage NUMERIC(18,6),
  time_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  time_stamp TEXT NOT NULL DEFAULT '',
  source_id TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(prescription_record_id, source_entry_key)
);

CREATE INDEX mongo_prescription_items_record_idx
  ON mongo_prescription_items(prescription_record_id, position);
