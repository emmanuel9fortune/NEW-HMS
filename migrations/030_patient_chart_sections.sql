CREATE TABLE patient_chart_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  section VARCHAR(32) NOT NULL CHECK (section IN ('vitals','lab_results','prescription','medication_chart','urine_chart','utilities_consumables')),
  title VARCHAR(180) NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_chart_entries_patient_idx ON patient_chart_entries(patient_id,section,created_at DESC);
