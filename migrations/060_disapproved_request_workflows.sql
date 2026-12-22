ALTER TABLE drug_prescriptions
  DROP CONSTRAINT drug_prescriptions_workflow_status_check;
ALTER TABLE drug_prescriptions
  ADD CONSTRAINT drug_prescriptions_workflow_status_check
    CHECK (workflow_status IN ('legacy','awaiting_cashier','checkout_pending','pharmacy_queue','dispensed','cancelled','disapproved')),
  ADD COLUMN disapproved_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN disapproved_at TIMESTAMPTZ;

ALTER TABLE patient_consumable_requests
  DROP CONSTRAINT patient_consumable_requests_workflow_status_check;
ALTER TABLE patient_consumable_requests
  ADD CONSTRAINT patient_consumable_requests_workflow_status_check
    CHECK (workflow_status IN ('awaiting_cashier','checkout_pending','consumables_queue','issued','cancelled','disapproved')),
  ADD COLUMN disapproved_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  ADD COLUMN disapproved_at TIMESTAMPTZ;

CREATE INDEX drug_prescriptions_disapproved_idx
  ON drug_prescriptions(disapproved_at DESC) WHERE workflow_status='disapproved';
CREATE INDEX patient_consumable_requests_disapproved_idx
  ON patient_consumable_requests(disapproved_at DESC) WHERE workflow_status='disapproved';
