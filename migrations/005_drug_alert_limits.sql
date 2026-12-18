ALTER TABLE drug_catalog ADD COLUMN expiry_warning_days INTEGER NOT NULL DEFAULT 90
  CHECK (expiry_warning_days BETWEEN 1 AND 3650);
