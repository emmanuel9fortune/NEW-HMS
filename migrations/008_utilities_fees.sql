CREATE TABLE finance_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  entry_type VARCHAR(16) NOT NULL CHECK (entry_type IN ('utility_bill','service_fee')),
  category VARCHAR(80) NOT NULL,
  description VARCHAR(300) NOT NULL DEFAULT '',
  amount NUMERIC(14,2) NOT NULL CHECK (amount >= 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'NGN',
  status VARCHAR(16) NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded','paid','waived')),
  reference_number VARCHAR(100) NOT NULL DEFAULT '',
  period_start DATE,
  period_end DATE,
  recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX finance_entries_created_idx ON finance_entries(created_at DESC);
CREATE INDEX finance_entries_category_idx ON finance_entries(entry_type,category);
INSERT INTO permissions(code,description) VALUES
 ('finance:read','View utility bills and service fees'),
 ('finance:manage','Record and update utility bills and service fees')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
