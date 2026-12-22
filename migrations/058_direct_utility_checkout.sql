UPDATE patient_utility_requests
SET workflow_status='checkout_pending',payment_status='awaiting_payment',updated_at=now()
WHERE workflow_status='awaiting_cashier';

DELETE FROM role_permissions
WHERE permission_id=(SELECT id FROM permissions WHERE code='utility_requests:process');
DELETE FROM permissions WHERE code='utility_requests:process';
