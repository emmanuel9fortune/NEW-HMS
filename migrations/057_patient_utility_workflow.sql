CREATE TABLE patient_utility_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  utility_id UUID NOT NULL REFERENCES utility_catalog(id) ON DELETE RESTRICT,
  requested_by UUID NOT NULL REFERENCES staff(id) ON DELETE RESTRICT,
  quantity NUMERIC(16,3) NOT NULL CHECK(quantity>0),
  bill_amount_ngn NUMERIC(14,2) NOT NULL CHECK(bill_amount_ngn>=0),
  patient_status_at_request VARCHAR(16) NOT NULL CHECK(patient_status_at_request IN ('inpatient','outpatient','emergency')),
  workflow_status VARCHAR(24) NOT NULL CHECK(workflow_status IN ('awaiting_cashier','checkout_pending','utilities_queue','issued','cancelled')),
  payment_status VARCHAR(20) NOT NULL CHECK(payment_status IN ('not_billed','awaiting_payment','paid','waived')),
  cashier_approved_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  cashier_approved_at TIMESTAMPTZ,
  issued_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  issued_at TIMESTAMPTZ,
  notes VARCHAR(500) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_utility_requests_patient_idx ON patient_utility_requests(patient_id,created_at DESC);
CREATE INDEX patient_utility_requests_workflow_idx ON patient_utility_requests(workflow_status,created_at DESC) WHERE workflow_status IN ('awaiting_cashier','utilities_queue');
CREATE INDEX patient_utility_requests_checkout_idx ON patient_utility_requests(payment_status,created_at DESC) WHERE payment_status='awaiting_payment';

CREATE TABLE patient_utility_request_payments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id UUID NOT NULL UNIQUE REFERENCES patient_utility_requests(id) ON DELETE RESTRICT,
  amount_ngn NUMERIC(14,2) NOT NULL CHECK(amount_ngn>=0),
  payment_method VARCHAR(40) NOT NULL,
  reference VARCHAR(120) NOT NULL DEFAULT '',
  received_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  paid_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO permissions(code,description) VALUES
 ('utility_requests:manage','Request utilities for patients from utility inventory'),
 ('utility_requests:process','Approve and fulfil patient utility requests')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
WHERE lower(r.name) LIKE '%nurse%' AND p.code='utility_requests:manage'
ON CONFLICT DO NOTHING;

INSERT INTO role_permissions(role_id,permission_id)
SELECT r.id,p.id FROM roles r CROSS JOIN permissions p
WHERE (lower(r.name) LIKE '%admin%' OR lower(r.name) LIKE '%store%' OR lower(r.name) LIKE '%utility%')
  AND p.code='utility_requests:process'
ON CONFLICT DO NOTHING;
