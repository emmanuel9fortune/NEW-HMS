ALTER TABLE drug_prescriptions
  ADD COLUMN prescription_group_id UUID,
  ADD COLUMN instruction TEXT NOT NULL DEFAULT '',
  ADD COLUMN interval_hours INTEGER CHECK (interval_hours IN (4,6,8,12,24,48)),
  ADD COLUMN duration_days NUMERIC(8,2) CHECK (duration_days > 0),
  ADD COLUMN dose_amount NUMERIC(14,3) CHECK (dose_amount > 0),
  ADD COLUMN dose_unit VARCHAR(32) NOT NULL DEFAULT '';

CREATE INDEX drug_prescriptions_group_idx ON drug_prescriptions(prescription_group_id,prescribed_at DESC) WHERE prescription_group_id IS NOT NULL;
