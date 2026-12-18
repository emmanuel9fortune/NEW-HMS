import 'dotenv/config';
import { randomInt } from 'node:crypto';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

type Item = { name: string; strength: string; form: string; base: string };
// Generic medicines and formulations are catalog examples drawn from Nigeria's
// 2024 Adult Essential Medicines List. Batch details and all prices are fictional.
const items: Item[] = [
  ['Acetylsalicylic acid','75 mg','tablet','tablets'],['Ibuprofen','400 mg','tablet','tablets'],['Paracetamol','500 mg','tablet','tablets'],
  ['Amoxicillin','500 mg','capsule','capsules'],['Metronidazole','400 mg','tablet','tablets'],['Secnidazole','500 mg','tablet','tablets'],
  ['Albendazole','400 mg','tablet','tablets'],['Diethylcarbamazine','100 mg','tablet','tablets'],['Ivermectin','3 mg','tablet','tablets'],
  ['Praziquantel','600 mg','tablet','tablets'],['Mebendazole','500 mg','tablet','tablets'],['Clindamycin','300 mg','capsule','capsules'],
  ['Cloxacillin','500 mg','capsule','capsules'],['Doxycycline','100 mg','capsule','capsules'],['Flucloxacillin','500 mg','capsule','capsules'],
  ['Gentamicin','40 mg/mL','injection, 2 mL ampoule','ampoules'],['Nitrofurantoin','100 mg','tablet','tablets'],
  ['Phenoxymethylpenicillin','250 mg','tablet','tablets'],['Sulfamethoxazole + trimethoprim','800 mg + 160 mg','tablet','tablets'],
  ['Tetracycline','250 mg','capsule','capsules'],['Azithromycin','500 mg','tablet','tablets'],['Cefixime','400 mg','capsule','capsules'],
  ['Cephalexin','500 mg','capsule','capsules'],['Cefazolin','1 g','powder for injection, vial','vials'],['Cefpodoxime','200 mg','tablet','tablets'],
  ['Ceftazidime','1 g','powder for injection, vial','vials'],['Ceftriaxone','1 g','powder for injection, vial','vials'],
  ['Cefuroxime','500 mg','tablet','tablets'],['Ciprofloxacin','500 mg','tablet','tablets'],['Fluconazole','150 mg','capsule','capsules'],
  ['Miconazole','2%','cream, tube','tubes'],['Artemether','80 mg/mL','injection, 1 mL ampoule','ampoules'],
  ['Artemether + lumefantrine','20 mg + 120 mg','tablet','tablets'],['Artesunate','60 mg','powder for injection, vial','vials'],
  ['Artesunate + amodiaquine','100 mg + 270 mg','tablet','tablets'],['Dihydroartemisinin + piperaquine','40 mg + 320 mg','tablet','tablets'],
  ['Bisoprolol','5 mg','tablet','tablets'],['Diltiazem','60 mg','tablet','tablets'],['Glyceryl trinitrate','500 micrograms','sublingual tablet','tablets'],
  ['Isosorbide dinitrate','5 mg','sublingual tablet','tablets'],['Amiodarone','200 mg','tablet','tablets'],['Atenolol','50 mg','tablet','tablets'],
  ['Amlodipine','5 mg','tablet','tablets'],['Captopril','25 mg','tablet','tablets'],['Enalapril','10 mg','tablet','tablets'],
  ['Hydralazine','50 mg','tablet','tablets'],['Hydrochlorothiazide','25 mg','tablet','tablets'],['Indapamide','2.5 mg','tablet','tablets'],
  ['Lisinopril','10 mg','tablet','tablets'],['Losartan','50 mg','tablet','tablets'],
].map(([name, strength, form, base]) => ({ name, strength, form, base }));

if (items.length !== 50) throw new Error(`Expected 50 catalog items; found ${items.length}`);
const pool = new pg.Pool({ connectionString });
const client = await pool.connect();
function dateOffset(days: number) {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
try {
  const identity = await client.query<{ db: string }>('SELECT current_database() AS db');
  if (identity.rows[0]?.db !== 'hospital_local_2026') throw new Error('Refusing to seed: DATABASE_URL is not the configured local hospital database.');
  await client.query('BEGIN');
  const existing = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM drug_catalog WHERE is_demo = true`,
  );
  if (Number(existing.rows[0]?.count ?? 0) > 0) throw new Error('Demo catalog already exists; refusing to duplicate it.');

  for (const [index, item] of items.entries()) {
    const lowStockThreshold = index % 5 === 0 ? 100 : index % 5 === 1 ? 200 : 0;
    const warningDays = [30, 60, 90, 120][index % 4]!;
    const drug = await client.query<{ id: string }>(
      `INSERT INTO drug_catalog (name,generic_name,strength,dosage_form,base_unit,manufacturer,low_stock_threshold,expiry_warning_days,is_demo)
       VALUES ($1,$1,$2,$3,$4,'', $5,$6,TRUE) RETURNING id`,
      [item.name, item.strength, item.form, item.base, lowStockThreshold, warningDays],
    );
    const drugId = drug.rows[0]!.id;
    const cartonFactor = 200;
    await client.query(
      `INSERT INTO drug_units (drug_id,unit_name,factor_to_base,is_base) VALUES ($1,'pack',10,FALSE)`, [drugId],
    );
    const carton = await client.query<{ id: string }>(
      `INSERT INTO drug_units (drug_id,unit_name,factor_to_base,is_base) VALUES ($1,'carton',$2,FALSE) RETURNING id`, [drugId, cartonFactor],
    );
    await client.query(
      `INSERT INTO drug_units (drug_id,unit_name,factor_to_base,is_base) VALUES ($1,$2,1,TRUE) RETURNING id`, [drugId, item.base],
    );
    const cartons = randomInt(2, 16);
    const quantity = cartons * cartonFactor;
    const soldOut = index % 13 === 0;
    const remaining = soldOut ? 0 : quantity;
    const expiryDays = index < 6 ? -randomInt(1, 150) : index < 16 ? randomInt(1, 90) : randomInt(120, 731);
    const batchNumber = `DEMO-${new Date().getUTCFullYear()}-${String(index + 1).padStart(3, '0')}-${randomInt(1000, 10000)}`;
    // Prices are randomly generated sample values only (Naira per carton).
    const purchasePerCarton = randomInt(500, 25001);
    const salePerCarton = Math.ceil(purchasePerCarton * (1.12 + randomInt(0, 31) / 100));
    const batch = await client.query<{ id: string }>(
      `INSERT INTO drug_batches (drug_id,batch_number,quantity,received_unit_id,base_quantity,remaining_quantity,
         purchase_cost_per_base,sale_price_per_base,expiry_date,is_demo)
       VALUES ($1,$2,$3,$4,$5,$6,$7::numeric/$8,$9::numeric/$8,$10,TRUE) RETURNING id`,
      [drugId, batchNumber, cartons, carton.rows[0]!.id,
        quantity, remaining, purchasePerCarton, cartonFactor, salePerCarton, dateOffset(expiryDays)],
    );
    const batchId = batch.rows[0]!.id;
    await client.query(
      `INSERT INTO drug_stock_movements (drug_id,batch_id,movement_type,quantity_base,cost_amount,currency_code,notes,is_demo)
       VALUES ($1,$2,'received',$3,$4,'NGN',$5,TRUE)`,
      [drugId, batchId, quantity, purchasePerCarton * cartons, `DEMO ONLY — fictional purchase price and opening stock; ${cartons} cartons. Not actual pharmacy stock.`],
    );
    if (soldOut) {
      await client.query(
        `INSERT INTO drug_stock_movements (drug_id,batch_id,movement_type,quantity_base,cost_amount,revenue_amount,profit_loss,currency_code,notes,is_demo)
         VALUES ($1,$2,'sale',$3,$4,$5,$6,'NGN','DEMO ONLY — simulated sample sale; not a real transaction.',TRUE)`,
        [drugId, batchId, quantity, purchasePerCarton * cartons, salePerCarton * cartons,
          (salePerCarton - purchasePerCarton) * cartons],
      );
    }
  }
  await client.query('COMMIT');
  console.log(`Inserted ${items.length} fictional demo-only drug catalog entries with randomized batch quantities, expiry dates, and NGN sample prices.`);
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
