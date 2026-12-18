CREATE TABLE patients (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 patient_number VARCHAR(32) NOT NULL UNIQUE,
 full_name VARCHAR(180) NOT NULL,
 date_of_birth DATE,
 sex VARCHAR(24) NOT NULL DEFAULT '',
 phone VARCHAR(40) NOT NULL DEFAULT '',
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE billable_services (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 name VARCHAR(120) NOT NULL UNIQUE,
 billing_unit VARCHAR(20) NOT NULL CHECK (billing_unit IN ('hour','day','use','flat')),
 rate_ngn NUMERIC(14,2) NOT NULL CHECK (rate_ngn >= 0),
 active BOOLEAN NOT NULL DEFAULT TRUE,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE patient_charges (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 patient_id UUID NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
 service_id UUID NOT NULL REFERENCES billable_services(id) ON DELETE RESTRICT,
 quantity NUMERIC(12,3) NOT NULL CHECK (quantity > 0),
 rate_ngn NUMERIC(14,2) NOT NULL CHECK (rate_ngn >= 0),
 amount_ngn NUMERIC(14,2) NOT NULL CHECK (amount_ngn >= 0),
 service_start TIMESTAMPTZ,
 service_end TIMESTAMPTZ,
 notes VARCHAR(500) NOT NULL DEFAULT '',
 recorded_by UUID REFERENCES staff(id) ON DELETE SET NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX patient_charges_patient_idx ON patient_charges(patient_id,created_at DESC);
INSERT INTO billable_services(name,billing_unit,rate_ngn) VALUES
 ('Bed occupancy','hour',0),('Electricity usage','hour',0),('Oxygen use','hour',0),
 ('Procedure / equipment use','use',0),('Other service','flat',0)
ON CONFLICT(name) DO NOTHING;
INSERT INTO permissions(code,description) VALUES
 ('patients:read','View patient records and charges'),
 ('patients:manage','Register patients and add billable services or patient charges')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
