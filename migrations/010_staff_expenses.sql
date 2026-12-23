CREATE TABLE staff_expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  staff_id UUID NOT NULL REFERENCES staff(id) ON DELETE RESTRICT,
  category VARCHAR(80) NOT NULL,
  description VARCHAR(300) NOT NULL DEFAULT '',
  amount_ngn NUMERIC(14,2) NOT NULL CHECK (amount_ngn > 0),
  expense_date DATE NOT NULL DEFAULT CURRENT_DATE,
  reference_number VARCHAR(100) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ,
  deleted_by UUID REFERENCES staff(id) ON DELETE SET NULL
);

CREATE INDEX staff_expenses_owner_date_idx ON staff_expenses(staff_id, expense_date DESC, created_at DESC);
CREATE INDEX staff_expenses_audit_date_idx ON staff_expenses(expense_date DESC);
