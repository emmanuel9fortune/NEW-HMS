ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS family_member_count INTEGER NOT NULL DEFAULT 0
    CHECK (family_member_count >= 0);

UPDATE patient_card_billing_config
SET family_morning_amount_ngn = COALESCE(family_morning_amount_ngn, 0),
    family_evening_amount_ngn = COALESCE(family_evening_amount_ngn, 0)
WHERE singleton_id = 1;

UPDATE billable_services
SET rate_ngn = COALESCE(rate_ngn, 0), active = TRUE
WHERE name IN ('Family morning card', 'Family evening card');
