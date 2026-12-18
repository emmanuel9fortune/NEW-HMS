CREATE SEQUENCE patient_number_seq START WITH 1;

ALTER TABLE patients
  ADD COLUMN address TEXT NOT NULL DEFAULT '',
  ADD COLUMN age NUMERIC(6,2),
  ADD COLUMN age_type VARCHAR(12) CHECK (age_type IN ('days','weeks','months','years')),
  ADD COLUMN religion VARCHAR(80) NOT NULL DEFAULT '',
  ADD COLUMN next_of_kin VARCHAR(180) NOT NULL DEFAULT '',
  ADD COLUMN next_of_kin_phone VARCHAR(40) NOT NULL DEFAULT '',
  ALTER COLUMN patient_number SET DEFAULT ('REG-' || lpad(nextval('patient_number_seq')::text, 6, '0'));

ALTER TABLE patients ADD CONSTRAINT patients_age_range_check CHECK (age IS NULL OR (age >= 0 AND age <= 130));
