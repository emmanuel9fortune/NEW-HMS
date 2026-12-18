DROP INDEX drug_catalog_identity_idx;
ALTER TABLE drug_catalog RENAME COLUMN unit_of_measure TO base_unit;
CREATE UNIQUE INDEX drug_catalog_identity_idx ON drug_catalog
  (lower(name), lower(strength), lower(dosage_form), lower(base_unit));

CREATE TABLE drug_units (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_id UUID NOT NULL REFERENCES drug_catalog(id) ON DELETE CASCADE,
  unit_name VARCHAR(32) NOT NULL,
  factor_to_base NUMERIC(18,6) NOT NULL CHECK (factor_to_base > 0),
  is_base BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX drug_units_name_idx ON drug_units (drug_id, lower(unit_name));

INSERT INTO drug_units (drug_id, unit_name, factor_to_base, is_base)
SELECT id, base_unit, 1, true FROM drug_catalog;

ALTER TABLE drug_batches ADD COLUMN received_unit_id UUID;
ALTER TABLE drug_batches ADD COLUMN base_quantity NUMERIC(18,6);
UPDATE drug_batches b SET received_unit_id = u.id, base_quantity = b.quantity
FROM drug_units u WHERE u.drug_id = b.drug_id AND u.is_base = true;
ALTER TABLE drug_batches ALTER COLUMN received_unit_id SET NOT NULL;
ALTER TABLE drug_batches ALTER COLUMN base_quantity SET NOT NULL;
ALTER TABLE drug_batches ADD CONSTRAINT drug_batches_received_unit_fk
  FOREIGN KEY (received_unit_id) REFERENCES drug_units(id) ON DELETE RESTRICT;
CREATE INDEX drug_batches_base_quantity_idx ON drug_batches (drug_id, base_quantity);
