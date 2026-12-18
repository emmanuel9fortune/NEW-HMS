CREATE TABLE patient_card_billing_config (
  singleton_id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (singleton_id = 1),
  morning_start TIME NOT NULL DEFAULT '06:00',
  evening_start TIME NOT NULL DEFAULT '18:00',
  morning_amount_ngn NUMERIC(14,2),
  evening_amount_ngn NUMERIC(14,2),
  updated_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO patient_card_billing_config(singleton_id) VALUES (1) ON CONFLICT DO NOTHING;

CREATE TABLE patient_visits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  visit_type VARCHAR(12) NOT NULL CHECK (visit_type IN ('new','returning')),
  card_period VARCHAR(8) CHECK (card_period IN ('morning','evening')),
  card_fee_amount_ngn NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (card_fee_amount_ngn >= 0),
  recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((visit_type = 'new' AND card_period IS NOT NULL) OR (visit_type = 'returning' AND card_period IS NULL)),
  CHECK (visit_type <> 'returning' OR card_fee_amount_ngn = 0)
);
CREATE INDEX patient_visits_patient_idx ON patient_visits(patient_id,created_at DESC);

ALTER TABLE patient_charges ADD COLUMN visit_id UUID REFERENCES patient_visits(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX patient_charges_visit_unique ON patient_charges(visit_id) WHERE visit_id IS NOT NULL;

INSERT INTO billable_services(name,billing_unit,rate_ngn) VALUES
  ('Morning card','flat',0),('Evening card','flat',0)
ON CONFLICT(name) DO NOTHING;
