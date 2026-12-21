CREATE TABLE patient_investigation_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  catalog_item_id UUID REFERENCES clinical_catalog_items(id) ON DELETE SET NULL,
  item_type VARCHAR(8) NOT NULL CHECK (item_type IN ('test','scan')),
  item_name VARCHAR(180) NOT NULL,
  item_description VARCHAR(500) NOT NULL DEFAULT '',
  price_ngn NUMERIC(14,2) NOT NULL CHECK (price_ngn >= 0),
  status VARCHAR(16) NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','in_progress','completed','cancelled')),
  requested_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX patient_investigation_requests_patient_date_idx
  ON patient_investigation_requests(patient_id,requested_at DESC);
