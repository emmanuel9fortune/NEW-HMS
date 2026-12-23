ALTER TABLE checkout_debtor_bills
  ALTER COLUMN bill_id TYPE TEXT USING bill_id::text;

ALTER TABLE checkout_debtor_bills
  DROP CONSTRAINT checkout_debtor_bills_bill_type_check;

ALTER TABLE checkout_debtor_bills
  ADD CONSTRAINT checkout_debtor_bills_bill_type_check
  CHECK (bill_type IN ('investigation','medication','consumable','utility','service','legacy'));
