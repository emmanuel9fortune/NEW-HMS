ALTER TABLE drug_prescriptions DROP CONSTRAINT drug_prescriptions_workflow_status_check;
ALTER TABLE drug_prescriptions ADD CONSTRAINT drug_prescriptions_workflow_status_check
  CHECK (workflow_status IN ('legacy','awaiting_cashier','checkout_pending','pharmacy_queue','dispensed','cancelled'));

UPDATE drug_prescriptions
SET workflow_status='checkout_pending',payment_status='awaiting_payment',updated_at=now()
WHERE patient_status_at_prescription='outpatient' AND workflow_status='awaiting_cashier';

-- Outpatient prescriptions should be checked out first. Historical orders
-- already in the cashier queue remain unchanged; new outpatient orders use
-- checkout_pending and are released to pharmacy only after payment.
