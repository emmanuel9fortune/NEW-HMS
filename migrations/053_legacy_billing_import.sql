CREATE TABLE legacy_bills (
  mongo_id CHAR(24) PRIMARY KEY,
  patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  patient_mongo_id VARCHAR(64),
  bill_type VARCHAR(40) NOT NULL DEFAULT '',
  status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
  patient_type VARCHAR(24),
  services JSONB NOT NULL DEFAULT '[]'::jsonb,
  instruction TEXT NOT NULL DEFAULT '',
  payment_status VARCHAR(24),
  payment_mode VARCHAR(80),
  payment_tag VARCHAR(80),
  paid_at TIMESTAMPTZ,
  paid_by VARCHAR(64),
  workflow JSONB NOT NULL DEFAULT '{}'::jsonb,
  financials JSONB NOT NULL DEFAULT '{}'::jsonb,
  bill_date TIMESTAMPTZ,
  source_timestamp VARCHAR(80),
  source_document JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX legacy_bills_patient_idx ON legacy_bills(patient_id,bill_date DESC);
CREATE INDEX legacy_bills_status_idx ON legacy_bills(status,bill_date DESC);
CREATE INDEX legacy_bills_type_idx ON legacy_bills(bill_type,bill_date DESC);

CREATE TABLE legacy_bill_items (
  mongo_id CHAR(24) PRIMARY KEY,
  bill_mongo_id CHAR(24) NOT NULL REFERENCES legacy_bills(mongo_id) ON DELETE RESTRICT,
  item_id VARCHAR(120),
  name TEXT NOT NULL DEFAULT '',
  service_type VARCHAR(80),
  source_type VARCHAR(40),
  quantity NUMERIC(18,3) NOT NULL DEFAULT 0,
  unit_price_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  total_price_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  cost_price_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  actual_cost_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  source_document JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX legacy_bill_items_bill_idx ON legacy_bill_items(bill_mongo_id);
CREATE INDEX legacy_bill_items_service_idx ON legacy_bill_items(service_type,source_type);

CREATE TABLE legacy_bill_audit_events (
  mongo_id CHAR(24) PRIMARY KEY,
  bill_mongo_id CHAR(24) NOT NULL REFERENCES legacy_bills(mongo_id) ON DELETE RESTRICT,
  action VARCHAR(40) NOT NULL,
  department VARCHAR(40),
  staff_mongo_id VARCHAR(64),
  amount_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  payment_mode VARCHAR(80),
  previous_status VARCHAR(24),
  new_status VARCHAR(24),
  previous_stage VARCHAR(40),
  new_stage VARCHAR(40),
  event_date TIMESTAMPTZ,
  source_document JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX legacy_bill_audit_bill_idx ON legacy_bill_audit_events(bill_mongo_id,event_date);

CREATE TABLE legacy_expenses (
  mongo_id CHAR(24) PRIMARY KEY,
  expense_date TIMESTAMPTZ,
  name TEXT NOT NULL DEFAULT '',
  receiver TEXT NOT NULL DEFAULT '',
  amount_ngn NUMERIC(18,2) NOT NULL DEFAULT 0,
  approved_by VARCHAR(64),
  purpose TEXT NOT NULL DEFAULT '',
  staff_mongo_id VARCHAR(64),
  allowance TEXT NOT NULL DEFAULT '',
  catalog TEXT NOT NULL DEFAULT '',
  source_document JSONB NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX legacy_expenses_date_idx ON legacy_expenses(expense_date DESC);
