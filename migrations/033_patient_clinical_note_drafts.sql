CREATE TABLE patient_clinical_note_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  doctor_staff_id UUID NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  diagnosis VARCHAR(500) NOT NULL DEFAULT '',
  note_text TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(patient_id,doctor_staff_id)
);
