-- Keep pre-existing requests as legacy history. Only newly-created requests
-- with a confirmed investigation payment enter the processing queue.
ALTER TABLE patient_investigation_requests
  DROP CONSTRAINT IF EXISTS patient_investigation_requests_status_check;

CREATE TABLE investigation_orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  billing_patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  payment_status VARCHAR(12) NOT NULL DEFAULT 'unpaid'
    CHECK (payment_status IN ('unpaid','paid','waived','refunded')),
  clinical_notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE patient_investigation_requests
  ADD COLUMN payment_status VARCHAR(12) NOT NULL DEFAULT 'legacy'
    CHECK (payment_status IN ('legacy','unpaid','paid','waived','refunded')),
  ADD COLUMN clinical_notes TEXT NOT NULL DEFAULT '',
  ADD COLUMN result_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN family_bill_patient_id UUID REFERENCES patients(id) ON DELETE SET NULL,
  ADD COLUMN order_id UUID REFERENCES investigation_orders(id) ON DELETE RESTRICT,
  ADD COLUMN processing_started_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN processing_started_at TIMESTAMPTZ,
  ADD COLUMN result_finalized_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN result_finalized_at TIMESTAMPTZ,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

UPDATE patient_investigation_requests SET status='historical';

ALTER TABLE patient_investigation_requests
  ADD CONSTRAINT patient_investigation_requests_status_check
  CHECK (status IN ('awaiting_payment','pending','in_progress','ready','cancelled','historical'));

CREATE TABLE investigation_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES investigation_orders(id) ON DELETE RESTRICT,
  amount_ngn NUMERIC(14,2) NOT NULL CHECK (amount_ngn >= 0),
  payment_method VARCHAR(40) NOT NULL,
  reference VARCHAR(120) NOT NULL DEFAULT '',
  received_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(order_id)
);

CREATE INDEX patient_investigation_queue_idx
  ON patient_investigation_requests(status,requested_at DESC)
  WHERE payment_status='paid' AND status IN ('pending','in_progress','ready');

CREATE TABLE investigation_result_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL REFERENCES patient_investigation_requests(id) ON DELETE CASCADE,
  version_number INTEGER NOT NULL CHECK (version_number > 0),
  result_text TEXT NOT NULL DEFAULT '',
  result_fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
  changed_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  change_type VARCHAR(20) NOT NULL CHECK (change_type IN ('draft_saved','finalized','edited')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(request_id,version_number)
);

CREATE TABLE investigation_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(160) NOT NULL,
  item_type VARCHAR(8) NOT NULL CHECK (item_type IN ('test','scan')),
  fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  report_html TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  updated_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX investigation_templates_active_idx ON investigation_templates(item_type,name) WHERE active;

INSERT INTO permissions(code,description) VALUES
 ('investigations:request','Request laboratory tests and scans for patients'),
 ('investigations:process','Start and process paid test and scan requests'),
 ('investigations:results:manage','Save, finalize, and revise investigation results'),
 ('investigations:templates:manage','Manage test and scan result templates'),
 ('checkout:manage','Confirm payments for patient charges and investigations')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
