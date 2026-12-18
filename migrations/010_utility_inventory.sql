CREATE TABLE utility_catalog (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), name VARCHAR(120) NOT NULL UNIQUE,
 base_unit VARCHAR(32) NOT NULL, low_stock_limit NUMERIC(16,3) NOT NULL DEFAULT 0 CHECK(low_stock_limit>=0),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX utility_catalog_name_lower_idx ON utility_catalog(lower(name));
CREATE TABLE utility_stock_movements (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(), utility_id UUID NOT NULL REFERENCES utility_catalog(id) ON DELETE RESTRICT,
 actor_id UUID REFERENCES staff(id) ON DELETE SET NULL,
 movement_type VARCHAR(16) NOT NULL CHECK(movement_type IN ('received','used','adjustment')),
 quantity NUMERIC(16,3) NOT NULL CHECK(quantity>0), notes VARCHAR(500) NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX utility_movements_item_idx ON utility_stock_movements(utility_id,created_at DESC);
INSERT INTO permissions(code,description) VALUES ('utilities:read','View utility inventory and usage'),('utilities:manage','Add utility inventory and record receipts or usage')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
INSERT INTO utility_catalog(name,base_unit,low_stock_limit) VALUES ('Electricity','kWh',0),('Bed occupancy','hours',0),('Generator fuel','L',0),('Water','L',0)
ON CONFLICT(name) DO NOTHING;
