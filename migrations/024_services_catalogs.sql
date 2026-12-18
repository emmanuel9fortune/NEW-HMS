CREATE TABLE diagnosis_catalog (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(180) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX diagnosis_catalog_name_lower_idx ON diagnosis_catalog(lower(name));

CREATE TABLE clinical_catalog_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_type VARCHAR(12) NOT NULL CHECK (item_type IN ('service','test','scan')),
  name VARCHAR(180) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  price_ngn NUMERIC(14,2) NOT NULL CHECK (price_ngn >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX clinical_catalog_type_name_lower_idx ON clinical_catalog_items(item_type,lower(name));

CREATE TABLE antenatal_package_prices (
  tier VARCHAR(12) PRIMARY KEY CHECK (tier IN ('basic','silver','gold')),
  price_ngn NUMERIC(14,2),
  updated_by UUID REFERENCES staff(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO antenatal_package_prices(tier) VALUES ('basic'),('silver'),('gold') ON CONFLICT DO NOTHING;
