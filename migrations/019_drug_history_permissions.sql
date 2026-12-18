INSERT INTO permissions(code,description) VALUES
 ('drug_history:read','View prescription, dispensing, expiry, and depletion history for drugs'),
 ('drug_history:manage','Record prescriptions and link dispenses to prescriptions')
ON CONFLICT(code) DO UPDATE SET description=EXCLUDED.description;
