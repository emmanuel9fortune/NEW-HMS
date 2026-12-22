CREATE TABLE IF NOT EXISTS patient_daily_activity (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  activity_date DATE NOT NULL DEFAULT (now() AT TIME ZONE 'Africa/Lagos')::date,
  activity_type VARCHAR(32) NOT NULL CHECK (activity_type IN ('check_in','diagnosis')),
  reason VARCHAR(120) NOT NULL DEFAULT 'Check in',
  recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(patient_id, activity_date)
);
CREATE INDEX IF NOT EXISTS patient_daily_activity_patient_idx ON patient_daily_activity(patient_id, activity_date DESC);
