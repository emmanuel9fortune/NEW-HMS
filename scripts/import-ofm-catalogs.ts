import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoDoc = Record<string, unknown> & { _id?: string | { $oid?: string } };
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe'
  : 'mongoexport');
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const pool = new pg.Pool({ connectionString });
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-ofm-catalogs-'));

function exportCollection(collection: string): Promise<void> {
  const out = path.join(tempDir, `${collection}.json`);
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', `--collection=${collection}`, '--jsonArray', `--out=${out}`], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`mongoexport failed for ofm.${collection} (exit ${code})`)));
  });
}
async function documents(collection: string): Promise<MongoDoc[]> {
  await exportCollection(collection);
  return JSON.parse(await readFile(path.join(tempDir, `${collection}.json`), 'utf8')) as MongoDoc[];
}
function mongoId(doc: MongoDoc): string | null {
  const id = typeof doc._id === 'string' ? doc._id : doc._id?.$oid;
  return id && /^[a-f\d]{24}$/i.test(id) ? id.toLowerCase() : null;
}
function cleanName(value: unknown): string { return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 180); }
function money(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000_000 ? amount : null;
}

const client = await pool.connect();
try {
  const target = await client.query<{ name: string; port: string }>('SELECT current_database() AS name,current_setting(\'port\') AS port');
  if (target.rows[0]?.name !== 'hospital_local_2026' || target.rows[0]?.port !== '5433') {
    throw new Error(`Refusing to import into unexpected PostgreSQL target (${target.rows[0]?.name}:${target.rows[0]?.port})`);
  }

  const [diagnoses, services, cards, subscriptions] = await Promise.all([
    documents('diagnoses'), documents('services'), documents('cards'), documents('subscribes'),
  ]);
  const diagnosisRows = new Map<string, { id: string; name: string }>();
  let skippedDiagnosis = 0;
  for (const doc of diagnoses) {
    const id = mongoId(doc);
    const name = cleanName(doc.name);
    if (!id || !name || String(doc.type ?? '').toLowerCase() !== 'diagnosis') { skippedDiagnosis++; continue; }
    const key = name.toLocaleLowerCase();
    const prior = diagnosisRows.get(key);
    if (!prior) diagnosisRows.set(key, { id, name });
    else {
      skippedDiagnosis++;
      if (id > prior.id) diagnosisRows.set(key, { id, name });
    }
  }

  const clinicalRows = new Map<string, { id: string; name: string; itemType: 'service'|'test'|'scan'; price: number; description: string }>();
  let skippedClinical = 0;
  let missingPrice = 0;
  for (const doc of services) {
    const id = mongoId(doc);
    const name = cleanName(doc.name);
    const sourceType = String(doc.type ?? '').trim().toLowerCase();
    if (!id || !name || sourceType === 'diagnosis') { skippedClinical++; continue; }
    // Dedicated card pricing is stored separately. Keep those two rows out of the clinical services list.
    if (sourceType === 'card' && /^regular card fee\s*\(\s*(morning|night)\s*\)$/i.test(name)) { skippedClinical++; continue; }
    const itemType = sourceType === 'test' ? 'test' : sourceType === 'scan' ? 'scan' : 'service';
    const price = money(doc.price);
    if (price === null) { missingPrice++; skippedClinical++; continue; }
    const key = `${itemType}:${name.toLocaleLowerCase()}`;
    const prior = clinicalRows.get(key);
    if (prior) {
      skippedClinical++;
      if (id > prior.id) clinicalRows.set(key, { id, name, itemType, price, description: sourceType ? `Imported from OFM services (${sourceType}).` : 'Imported from OFM services.' });
      continue;
    }
    clinicalRows.set(key, { id, name, itemType, price, description: sourceType ? `Imported from OFM services (${sourceType}).` : 'Imported from OFM services.' });
  }

  const cardDocument = cards[0];
  const legacyCardFees = services.filter((doc) => String(doc.type ?? '').toLowerCase() === 'card' && /^regular card fee\s*\(\s*(morning|night)\s*\)$/i.test(cleanName(doc.name)));
  const cardSource = cardDocument ? {
    morning: money(cardDocument.morningCardAmount), evening: money(cardDocument.eveningCardAmount), family: money(cardDocument.familyCardAmount),
  } : null;
  const configuredFeeByPeriod = new Map<string, number | null>();
  for (const doc of legacyCardFees) {
    const name = cleanName(doc.name).toLowerCase();
    const period = name.includes('morning') ? 'morning' : 'evening';
    configuredFeeByPeriod.set(period, money(doc.price));
  }
  const morningFee = configuredFeeByPeriod.get('morning');
  const eveningFee = configuredFeeByPeriod.get('evening');
  if (morningFee === null || morningFee === undefined || eveningFee === null || eveningFee === undefined) {
    throw new Error('Both regular card fee prices must exist in ofm.services before importing card billing.');
  }
  const subscriptionSummary = subscriptions.map((doc) => ({ name: cleanName(doc.name), package: cleanName(doc.suscript), duration: cleanName(doc.duration) }));

  await client.query('BEGIN');
  async function archive(collection:string,doc:MongoDoc){
    const sourceId=mongoId(doc)??`sha256:${createHash('sha256').update(JSON.stringify(doc)).digest('hex')}`;
    await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document)
      VALUES('ofm',$1,$2,'raw catalog/configuration source snapshot',$3::jsonb)
      ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[collection,sourceId,JSON.stringify(doc)]);
  }
  for(const doc of diagnoses)await archive('diagnoses',doc);
  for(const doc of services)await archive('services',doc);
  for(const doc of cards)await archive('cards',doc);
  for(const doc of subscriptions)await archive('subscribes',doc);
  let importedDiagnoses = 0;
  let updatedDiagnoses = 0;
  for (const row of diagnosisRows.values()) {
    const updated = await client.query(`UPDATE diagnosis_catalog SET name=$2,source_mongo_id=$1,active=true
      WHERE id=(SELECT id FROM diagnosis_catalog WHERE source_mongo_id=$1 OR lower(name)=lower($2) LIMIT 1) RETURNING id`, [row.id, row.name]);
    if (updated.rowCount) updatedDiagnoses++;
    if (!updated.rowCount) {
      const inserted = await client.query(`INSERT INTO diagnosis_catalog(name,source_mongo_id) VALUES($1,$2) RETURNING id`, [row.name, row.id]);
      if (inserted.rowCount) importedDiagnoses++;
    }
  }
  let importedClinical = 0;
  let updatedClinical = 0;
  for (const row of clinicalRows.values()) {
    const updated = await client.query(`UPDATE clinical_catalog_items SET name=$3,description=$4,price_ngn=$5,source_mongo_id=$1,active=true,updated_at=now()
      WHERE id=(SELECT id FROM clinical_catalog_items WHERE source_mongo_id=$1 OR (item_type=$2 AND lower(name)=lower($3)) LIMIT 1) RETURNING id`,
    [row.id, row.itemType, row.name, row.description, row.price]);
    if (updated.rowCount) updatedClinical++;
    if (!updated.rowCount) {
      const inserted = await client.query(`INSERT INTO clinical_catalog_items(item_type,name,description,price_ngn,source_mongo_id) VALUES($1,$2,$3,$4,$5) RETURNING id`,
        [row.itemType, row.name, row.description, row.price, row.id]);
      if (inserted.rowCount) importedClinical++;
    }
  }
  await client.query(`UPDATE patient_card_billing_config SET morning_amount_ngn=$1,evening_amount_ngn=$2,family_morning_amount_ngn=$3,family_evening_amount_ngn=$3,updated_at=now() WHERE singleton_id=1`, [morningFee, eveningFee, cardSource?.family ?? 0]);
  await client.query(`UPDATE billable_services SET rate_ngn=$1,active=true WHERE name='Morning card'`, [morningFee]);
  await client.query(`UPDATE billable_services SET rate_ngn=$1,active=true WHERE name='Evening card'`, [eveningFee]);
  await client.query(`UPDATE billable_services SET rate_ngn=$1,active=true WHERE name IN ('Family morning card','Family evening card')`, [cardSource?.family ?? 0]);
  const actor = await client.query<{ id: string }>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id
    WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'catalogs.ofm_imported','MongoDB ofm',$2)`, [
    actor.rows[0]?.id ?? null,
    JSON.stringify({ importedDiagnoses, updatedDiagnoses, importedClinical, updatedClinical, skippedDiagnosis, skippedClinical, missingPrice, archiveCounts:{diagnoses:diagnoses.length,services:services.length,cards:cards.length,subscribes:subscriptions.length},cardSource, legacyCardFees: legacyCardFees.map((doc) => ({ name: cleanName(doc.name), price: money(doc.price) })), subscriptions: subscriptionSummary, antenatalPriceSourceFound: false }),
  ]);
  await client.query('COMMIT');

  console.log(JSON.stringify({
    diagnosisSource: diagnoses.length, diagnosesAvailable: diagnosisRows.size, diagnosesImported: importedDiagnoses, diagnosesUpdated: updatedDiagnoses, skippedDiagnosis,diagnosisDocumentsArchived:diagnoses.length,
    serviceSource: services.length, clinicalAvailable: clinicalRows.size, clinicalImported: importedClinical, clinicalUpdated: updatedClinical, skippedClinical, missingPrice,serviceDocumentsArchived:services.length,cardDocumentsArchived:cards.length,subscriptionDocumentsArchived:subscriptions.length,
    cardConfigurationSource: cardSource, cardFeesApplied: { morning: morningFee, evening: eveningFee, family: cardSource?.family ?? 0 }, legacyCardFeeRecords: legacyCardFees.map((doc) => ({ name: cleanName(doc.name), price: money(doc.price) })),
    subscriptions: subscriptionSummary, antenatalPackagePricesFound: false,
  }, null, 2));
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  client.release();
  await pool.end();
  await rm(tempDir, { recursive: true, force: true });
}
