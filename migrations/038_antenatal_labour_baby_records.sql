CREATE TABLE antenatal_labour_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  source_mongo_id TEXT NOT NULL UNIQUE,
  source_uid TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT '',
  bp TEXT NOT NULL DEFAULT '',
  rr NUMERIC,
  temperature NUMERIC,
  contraction NUMERIC,
  intensity NUMERIC,
  fhr NUMERIC,
  pr NUMERIC,
  ve NUMERIC,
  staff_id TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX antenatal_labour_patient_idx ON antenatal_labour_records(patient_id,position);

CREATE TABLE antenatal_baby_vitals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  source_mongo_id TEXT NOT NULL UNIQUE,
  source_uid TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  date TEXT NOT NULL DEFAULT '',
  pulse NUMERIC,
  respiratory NUMERIC,
  temperature NUMERIC,
  height NUMERIC,
  weight NUMERIC,
  bmi NUMERIC,
  spo NUMERIC,
  oxygen NUMERIC,
  rbs NUMERIC,
  hc NUMERIC,
  staff_id TEXT NOT NULL DEFAULT '',
  source_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX antenatal_baby_patient_idx ON antenatal_baby_vitals(patient_id,position);
