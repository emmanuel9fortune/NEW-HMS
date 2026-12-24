import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type OfmRecord = {
  _id?: { $oid?: string } | string;
  name?: unknown; type?: unknown; quantity?: unknown; originalQuantity?: unknown;
  batch?: unknown; expireDate?: unknown; originalPrice?: unknown; sellingPrice?: unknown;
  limit?: unknown; explimit?: unknown; unit?: unknown; class?: unknown;
};

const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe'
  : 'mongoexport');
async function exportUtils():Promise<OfmRecord[]>{
  const tempDir=await mkdtemp(path.join(os.tmpdir(),'hospital-ofm-utils-'));
  const exportFile=path.join(tempDir,'utils.json');
  try{
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(mongoExport,['--uri',mongoUri,'--db=ofm','--collection=utils','--jsonArray',`--out=${exportFile}`],{stdio:'ignore'});
      child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`mongoexport failed for ofm.utils (exit ${code})`)));
    });
    return JSON.parse(await readFile(exportFile,'utf8')) as OfmRecord[];
  }finally{await rm(tempDir,{recursive:true,force:true})}
}
const records = await exportUtils();
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

function sourceId(record: OfmRecord) {
  const raw = typeof record._id === 'string' ? record._id : record._id?.$oid;
  if (!raw || !/^[a-f\d]{24}$/i.test(raw)) return null;
  return raw.toLowerCase();
}
function numberOrNull(value: unknown) {
  if (value === null || value === undefined || value === '') return null;
  const valueNumber = Number(value);
  return Number.isFinite(valueNumber) ? valueNumber : null;
}
function cleanName(value: unknown) { return String(value ?? '').trim().replace(/\s+/g, ' '); }
function expiryDate(value: unknown): string | null {
  let timestamp = numberOrNull(value);
  if (timestamp === null || timestamp <= 0) return null;
  if (timestamp >= 1e12) timestamp = Math.floor(timestamp / 1000);
  const date = new Date(timestamp * 1000);
  const year = date.getUTCFullYear();
  if (year < 2000 || year > 2100) return null;
  return date.toISOString().slice(0, 10);
}
function threshold(value: unknown) { return Math.max(0, numberOrNull(value) ?? 0); }
function inferForm(name: string) {
  const n = name.toLowerCase();
  for (const form of ['injection', 'tablet', 'capsule', 'syrup', 'suspension', 'cream', 'ointment', 'drops', 'sachet', 'suppository', 'inhaler', 'solution', 'powder']) {
    if (n.includes(form)) return form;
  }
  return 'Unspecified';
}
function classify(record: OfmRecord): 'drug' | 'consumable' | 'utility' | null {
  const type = String(record.type ?? '').trim().toLowerCase();
  if (type === 'drugs') return 'drug';
  if (type === 'consumable') return 'consumable';
  const name = cleanName(record.name).toLowerCase();
  if (type === 'utils' && /tissue paper|nylon\s*size|chromic|chlr0nic|latex hand gloves|morning fresh|\bjik\b|izeal|detergent/.test(name)) return 'consumable';
  if (type === 'utils') return 'utility';
  if (!type) {
    if (/cotton wool|wound dressing|\bneedle\b/.test(name)) return 'consumable';
    if (/injection|hydrochlorothiazide|\bpcm\b|150\s*mg|saccharomyces|bioflor/.test(name)) return 'drug';
  }
  return null;
}
function unitName(record: OfmRecord) {
  const unit = cleanName(record.unit);
  return unit && unit.length <= 32 ? unit : 'units';
}
function batchName(value: unknown, id: string) {
  const original = cleanName(value);
  return (original || `OFM-${id.slice(-12)}`).slice(0, 100);
}
function note(record: OfmRecord, id: string, kind: string) {
  const originalQuantity = numberOrNull(record.originalQuantity);
  const purchase = numberOrNull(record.originalPrice);
  const sale = numberOrNull(record.sellingPrice);
  return [
    `Imported ${kind} inventory snapshot from OFM utils; source MongoDB id ${id}.`,
    `Source batch: ${cleanName(record.batch) || '(missing)'}.`,
    `Source original quantity: ${originalQuantity ?? '(missing)'}.`,
    `Expiry: ${expiryDate(record.expireDate) ?? '(not recorded or invalid in source)'}.`,
    `Source prices: purchase ${purchase ?? '(missing)'}, sale ${sale ?? '(missing)'} NGN per source unit.`,
    `Source class: ${cleanName(record.class) || '(missing)'}.`,
  ].join(' ').slice(0, 500);
}

const client = await pool.connect();
try {
  const target = await client.query<{ name: string; port: string }>(`SELECT current_database() AS name, current_setting('port') AS port`);
  if (target.rows[0]?.name !== 'hospital_local_2026' || target.rows[0]?.port !== '5433') {
    throw new Error(`Refusing to import into unexpected PostgreSQL target (${target.rows[0]?.name}:${target.rows[0]?.port})`);
  }
  await client.query('BEGIN');
  const actorResult = await client.query<{ id: string }>(
    `SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id
     WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`,
  );
  const actorId = actorResult.rows[0]?.id ?? null;
  const counts = { drug: 0, consumable: 0, utility: 0, skipped: 0, alreadyImported: 0 };
  for(const record of records){
    const id=sourceId(record)??`sha256:${createHash('sha256').update(JSON.stringify(record)).digest('hex')}`;
    await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document)
      VALUES('ofm','utils',$1,'raw inventory source snapshot',$2::jsonb)
      ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[id,JSON.stringify(record)]);
  }

  for (const record of records) {
    const id = sourceId(record);
    const name = cleanName(record.name);
    const kind = classify(record);
    const quantity = numberOrNull(record.quantity);
    if (!id || !name || quantity === null || quantity < 0 || name.length > 160 || !kind) {
      counts.skipped += 1;
      continue;
    }
    const prior = await client.query('SELECT 1 FROM ofm_imported_records WHERE mongo_id=$1', [id]);
    if (prior.rowCount) { counts.alreadyImported += 1; continue; }
    const expiry = expiryDate(record.expireDate);
    const purchase = Math.max(0, numberOrNull(record.originalPrice) ?? 0);
    const sale = Math.max(0, numberOrNull(record.sellingPrice) ?? 0);
    const batch = batchName(record.batch, id);
    const sourceNote = note(record, id, kind);

    if (kind === 'drug') {
      const baseUnit = unitName(record);
      const form = inferForm(name);
      const catalogResult = await client.query<{ id: string }>(
        `INSERT INTO drug_catalog (name,generic_name,strength,dosage_form,base_unit,manufacturer,low_stock_threshold,expiry_warning_days,is_demo)
         VALUES ($1,'','',$2,$3,'',$4,$5,false)
         ON CONFLICT (lower(name),lower(strength),lower(dosage_form),lower(base_unit)) DO UPDATE
         SET low_stock_threshold=GREATEST(drug_catalog.low_stock_threshold,EXCLUDED.low_stock_threshold)
         RETURNING id`,
        [name, form, baseUnit, threshold(record.limit), Math.min(3650, Math.max(1, threshold(record.explimit) || 90))],
      );
      const drugId = catalogResult.rows[0]!.id;
      const unitResult = await client.query<{ id: string }>(
        `INSERT INTO drug_units (drug_id,unit_name,factor_to_base,is_base) VALUES ($1,$2,1,true)
         ON CONFLICT (drug_id,lower(unit_name)) DO UPDATE SET is_base=true RETURNING id`, [drugId, baseUnit],
      );
      let finalBatch = batch;
      const collision = await client.query('SELECT 1 FROM drug_batches WHERE drug_id=$1 AND batch_number=$2', [drugId, finalBatch]);
      if (collision.rowCount) finalBatch = `OFM-${id.slice(-12)}`;
      const batchResult = await client.query<{ id: string }>(
        `INSERT INTO drug_batches (drug_id,batch_number,quantity,expiry_date,created_by,received_unit_id,base_quantity,remaining_quantity,purchase_cost_per_base,sale_price_per_base,is_demo)
         VALUES ($1,$2,$3,$4,$5,$6,$3,$3,$7,$8,false) RETURNING id`,
        [drugId, finalBatch, quantity, expiry, actorId, unitResult.rows[0]!.id, purchase, sale],
      );
      if (quantity > 0) await client.query(
        `INSERT INTO drug_stock_movements (drug_id,batch_id,actor_id,movement_type,quantity_base,cost_amount,currency_code,notes,is_demo)
         VALUES ($1,$2,$3,'received',$4,round($4::numeric*$5::numeric,2),'NGN',$6,false)`,
        [drugId, batchResult.rows[0]!.id, actorId, quantity, purchase, sourceNote],
      );
      await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
        VALUES ($1,'inventory.ofm_imported','drug_batch',$2,$3)`,
        [actorId, batchResult.rows[0]!.id, JSON.stringify({ source: 'MongoDB ofm.utils', sourceId: id, originalBatch: cleanName(record.batch), sourceExpiry: record.expireDate ?? null })]);
      await client.query('INSERT INTO ofm_imported_records (mongo_id,inventory_type,postgres_record_id) VALUES ($1,$2,$3)', [id, kind, batchResult.rows[0]!.id]);
    } else if (kind === 'consumable') {
      const baseUnit = unitName(record);
      const catalogResult = await client.query<{ id: string }>(
        `INSERT INTO consumable_catalog (name,description,base_unit,low_stock_threshold) VALUES ($1,$2,$3,$4)
         ON CONFLICT (lower(name),lower(base_unit)) DO UPDATE
         SET low_stock_threshold=GREATEST(consumable_catalog.low_stock_threshold,EXCLUDED.low_stock_threshold) RETURNING id`,
        [name, `Imported from OFM utils (source class: ${cleanName(record.class) || 'unspecified'})`.slice(0, 300), baseUnit, threshold(record.limit)],
      );
      const consumableId = catalogResult.rows[0]!.id;
      const unitResult = await client.query<{ id: string }>(
        `INSERT INTO consumable_units (consumable_id,unit_name,factor_to_base,is_base) VALUES ($1,$2,1,true)
         ON CONFLICT (consumable_id,lower(unit_name)) DO UPDATE SET is_base=true RETURNING id`, [consumableId, baseUnit],
      );
      let finalBatch = batch;
      const collision = await client.query('SELECT 1 FROM consumable_batches WHERE consumable_id=$1 AND batch_number=$2', [consumableId, finalBatch]);
      if (collision.rowCount) finalBatch = `OFM-${id.slice(-12)}`;
      const batchResult = await client.query<{ id: string }>(
        `INSERT INTO consumable_batches (consumable_id,batch_number,quantity,received_unit_id,base_quantity,remaining_quantity,created_by,expiry_date,purchase_cost_per_base,sale_price_per_base)
         VALUES ($1,$2,$3,$4,$3,$3,$5,$6,$7,$8) RETURNING id`,
        [consumableId, finalBatch, quantity, unitResult.rows[0]!.id, actorId, expiry, purchase, sale],
      );
      if (quantity > 0) await client.query(
        `INSERT INTO consumable_stock_movements (consumable_id,batch_id,actor_id,movement_type,quantity_base,notes)
         VALUES ($1,$2,$3,'received',$4,$5)`, [consumableId, batchResult.rows[0]!.id, actorId, quantity, sourceNote],
      );
      await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
        VALUES ($1,'inventory.ofm_imported','consumable_batch',$2,$3)`,
        [actorId, batchResult.rows[0]!.id, JSON.stringify({ source: 'MongoDB ofm.utils', sourceId: id, originalBatch: cleanName(record.batch), sourceExpiry: record.expireDate ?? null })]);
      await client.query('INSERT INTO ofm_imported_records (mongo_id,inventory_type,postgres_record_id) VALUES ($1,$2,$3)', [id, kind, batchResult.rows[0]!.id]);
    } else {
      const found = await client.query<{ id: string }>('SELECT id FROM utility_catalog WHERE lower(name)=lower($1)', [name]);
      const sourcePurchasePrice = numberOrNull(record.originalPrice);
      const purchaseCost = sourcePurchasePrice === null ? null : Math.max(0, sourcePurchasePrice);
      const values = [name, unitName(record), threshold(record.limit), purchaseCost];
      let utilityId: string;
      if (found.rows[0]) {
        utilityId = found.rows[0].id;
        await client.query('UPDATE utility_catalog SET base_unit=$2,low_stock_limit=$3,purchase_cost_per_unit=COALESCE(purchase_cost_per_unit,$4) WHERE id=$1', [utilityId, ...values.slice(1)]);
      } else {
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO utility_catalog (name,base_unit,low_stock_limit,purchase_cost_per_unit) VALUES ($1,$2,$3,$4) RETURNING id`, values,
        );
        utilityId = inserted.rows[0]!.id;
      }
      if (quantity > 0) await client.query(
        `INSERT INTO utility_stock_movements (utility_id,actor_id,movement_type,quantity,notes)
         VALUES ($1,$2,'received',$3,$4)`, [utilityId, actorId, quantity, `Imported opening balance from OFM utils; source MongoDB id ${id}.`],
      );
      await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
        VALUES ($1,'inventory.ofm_imported','utility_inventory',$2,$3)`,
        [actorId, utilityId, JSON.stringify({ source: 'MongoDB ofm.utils', sourceId: id, sourceQuantity: quantity, sourceOriginalQuantity: numberOrNull(record.originalQuantity) })]);
      await client.query('INSERT INTO ofm_imported_records (mongo_id,inventory_type,postgres_record_id) VALUES ($1,$2,$3)', [id, kind, utilityId]);
    }
    counts[kind] += 1;
  }
  await client.query('COMMIT');
  console.log(JSON.stringify({ sourceRecords: records.length, rawSourceDocumentsArchived: records.length, imported: counts, target: target.rows[0], actorRecorded: Boolean(actorId) }, null, 2));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
