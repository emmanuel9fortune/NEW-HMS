ALTER TABLE staff_expenses
  ADD COLUMN source_legacy_expense_id CHAR(24) REFERENCES legacy_expenses(mongo_id) ON DELETE RESTRICT;

CREATE UNIQUE INDEX staff_expenses_legacy_source_unique
  ON staff_expenses(source_legacy_expense_id)
  WHERE source_legacy_expense_id IS NOT NULL;

INSERT INTO staff_expenses(
  staff_id, category, description, amount_ngn, expense_date, reference_number, source_legacy_expense_id
)
SELECT s.id,
       COALESCE(NULLIF(btrim(e.name), ''), 'Imported expense'),
       COALESCE(e.purpose, ''),
       e.amount_ngn,
       e.expense_date::date,
       '',
       e.mongo_id
FROM legacy_expenses e
JOIN staff s ON lower(s.mongo_id) = lower(e.staff_mongo_id)
WHERE e.amount_ngn > 0
ON CONFLICT (source_legacy_expense_id) WHERE source_legacy_expense_id IS NOT NULL DO NOTHING;
