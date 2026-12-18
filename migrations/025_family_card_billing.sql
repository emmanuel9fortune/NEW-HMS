ALTER TABLE patient_card_billing_config
  ADD COLUMN family_morning_amount_ngn NUMERIC(14,2),
  ADD COLUMN family_evening_amount_ngn NUMERIC(14,2);

INSERT INTO billable_services(name,billing_unit,rate_ngn,active) VALUES
  ('Family morning card','flat',0,false),
  ('Family evening card','flat',0,false)
ON CONFLICT(name) DO NOTHING;
