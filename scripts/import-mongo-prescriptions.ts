import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type Doc = Record<string, unknown>;
type MongoPrescriptionItem = Doc & { _id?: unknown };
type MongoPrescription = Doc & { _id?: unknown; uid?: unknown; prescribe?: unknown; instruction?: unknown };

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe'
  : 'mongoexport');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-prescription-history-'));
const pool = new pg.Pool({ connectionString });

function exportPrescriptions(): Promise<string> {
  const output = path.join(tempDir, 'prescribes.json');
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', '--collection=prescribes', '--jsonArray', `--out=${output}`], { stdio: 'ignore', windowsHide: true });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve(output) : reject(new Error(`mongoexport failed for ofm.prescribes (exit ${code})`)));
  });
}

function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value).trim();
  if (typeof value === 'object') {
    const candidate = value as { $oid?: unknown; $date?: unknown };
    if (candidate.$oid !== undefined) return String(candidate.$oid).trim();
    if (candidate.$date !== undefined) return text(candidate.$date);
  }
  return '';
}

function objectId(value: unknown): string {
  const raw = text(value).toLowerCase();
  return /^[a-f0-9]{24}$/.test(raw) ? raw : '';
}

function numeric(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const result = Number(value);
  if (!Number.isFinite(result)) throw new Error(`Invalid numeric prescription field: ${String(value)}`);
  return result;
}

function asObject(value: unknown): Doc {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Doc : {};
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { const parsed: unknown = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

function fallbackId(parentId: string, item: MongoPrescriptionItem, index: number): string {
  return objectId(item._id) || createHash('sha256').update(`${parentId}:${index}`).digest('hex').slice(0, 24);
}

const client = await pool.connect();
try {
  const output = await exportPrescriptions();
  const documents = JSON.parse(await readFile(output, 'utf8')) as MongoPrescription[];
  const target = await client.query<{ name: string; port: string }>("SELECT current_database() AS name,current_setting('port') AS port");
  if (target.rows[0]?.name !== 'hospital_local_2026' || target.rows[0]?.port !== '5433') {
    throw new Error('Refusing to import prescriptions into an unexpected PostgreSQL target');
  }

  const patientResult = await client.query<{ id: string; mongo_id: string | null; source_uid: string | null }>("SELECT id,mongo_id,mongo_data->>'uid' AS source_uid FROM patients");
  const patients = new Map<string, typeof patientResult.rows[number]>();
  for (const row of patientResult.rows) {
    if (row.mongo_id?.trim()) patients.set(row.mongo_id.trim().toLowerCase(), row);
    if (row.source_uid?.trim()) patients.set(row.source_uid.trim().toLowerCase(), row);
  }
  const staffResult = await client.query<{ id: string; mongo_id: string | null; full_name: string }>('SELECT id,mongo_id,full_name FROM staff');
  const staff = new Map<string, typeof staffResult.rows[number]>();
  for (const row of staffResult.rows) {
    if (row.mongo_id) staff.set(row.mongo_id.trim().toLowerCase(), row);
    if (row.full_name.trim()) staff.set(row.full_name.trim().toLowerCase(), row);
  }

  await client.query('BEGIN');
  let insertedRecords = 0;
  let refreshedRecords = 0;
  let insertedItems = 0;
  let refreshedItems = 0;
  let unmatchedPatients = 0;
  let unmatchedDoctors = 0;
  let missingUid = 0;
  let invalidParentIds = 0;

  for (const document of documents) {
    const sourceId = objectId(document._id);
    if (!sourceId) { invalidParentIds++; continue; }
    const uid = text(document.uid).toLowerCase();
    const patient = patients.get(uid);
    const doctorReference = text(document.doctorID);
    const doctor = staff.get(doctorReference.toLowerCase());
    if (!uid) missingUid++;
    if (uid && !patient) unmatchedPatients++;
    if (doctorReference && !doctor) unmatchedDoctors++;

    const saved = await client.query<{ id: string; inserted: boolean }>(`INSERT INTO mongo_prescription_records
      (source_mongo_id,patient_id,patient_mongo_id,instruction,doctor_id,doctor_reference,time_stamp,status,tag,flag,oid,source_data)
      VALUES($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
      ON CONFLICT(source_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,
      instruction=EXCLUDED.instruction,doctor_id=EXCLUDED.doctor_id,doctor_reference=EXCLUDED.doctor_reference,time_stamp=EXCLUDED.time_stamp,
      status=EXCLUDED.status,tag=EXCLUDED.tag,flag=EXCLUDED.flag,oid=EXCLUDED.oid,source_data=EXCLUDED.source_data,updated_at=now()
      RETURNING id,(xmax=0) AS inserted`, [sourceId, patient?.id ?? null, uid, JSON.stringify(document.instruction ?? []), doctor?.id ?? null,
      doctorReference.slice(0, 120), text(document.timeStamp), text(document.status), text(document.tag), text(document.flag), text(document.oid), JSON.stringify(document)]);
    const record = saved.rows[0]!;
    if (record.inserted) insertedRecords++; else refreshedRecords++;

    const items = asArray(document.prescribe).map(asObject) as MongoPrescriptionItem[];
    for (const [index, item] of items.entries()) {
      const entryKey = fallbackId(sourceId, item, index);
      const itemResult = await client.query<{ inserted: boolean }>(`INSERT INTO mongo_prescription_items
        (prescription_record_id,position,source_entry_key,source_entry_mongo_id,drugs,quantity,price,days,days_on,dosage,time_text,status,time_stamp,source_id,source_data)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)
        ON CONFLICT(prescription_record_id,source_entry_key) DO UPDATE SET source_entry_mongo_id=EXCLUDED.source_entry_mongo_id,
        position=EXCLUDED.position,drugs=EXCLUDED.drugs,quantity=EXCLUDED.quantity,price=EXCLUDED.price,days=EXCLUDED.days,days_on=EXCLUDED.days_on,
        dosage=EXCLUDED.dosage,time_text=EXCLUDED.time_text,status=EXCLUDED.status,time_stamp=EXCLUDED.time_stamp,
        source_id=EXCLUDED.source_id,source_data=EXCLUDED.source_data,updated_at=now() RETURNING (xmax=0) AS inserted`,
      [record.id, index, entryKey, objectId(item._id) || null, text(item.drugs), numeric(item.quantity), numeric(item.price), numeric(item.days),
        numeric(item.daysOn), numeric(item.dosage), text(item.time), text(item.status), text(item.timeStamp), text(item.id), JSON.stringify(item)]);
      if (itemResult.rows[0]?.inserted) insertedItems++; else refreshedItems++;
    }
  }

  const verification = await client.query<{ records: string; items: string; unlinked: string }>(`SELECT
    count(DISTINCT r.id)::text AS records,count(i.id)::text AS items,count(DISTINCT r.id) FILTER(WHERE r.patient_id IS NULL)::text AS unlinked
    FROM mongo_prescription_records r LEFT JOIN mongo_prescription_items i ON i.prescription_record_id=r.id`);
  const actor = await client.query<{ id: string }>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id
    WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);
  const summary = { sourceDocuments: documents.length, sourceItems: documents.reduce((count, doc) => count + asArray(doc.prescribe).length, 0),
    insertedRecords, refreshedRecords, insertedItems, refreshedItems, unmatchedPatients, unmatchedDoctors, missingUid, invalidParentIds,
    postgresRecords: Number(verification.rows[0]?.records ?? 0), postgresItems: Number(verification.rows[0]?.items ?? 0),
    postgresUnlinkedRecords: Number(verification.rows[0]?.unlinked ?? 0) };
  if (summary.postgresRecords < insertedRecords + refreshedRecords || summary.postgresItems < insertedItems + refreshedItems) {
    throw new Error('Prescription migration verification failed: PostgreSQL row counts are lower than the imported source records');
  }
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'prescriptions.mongo_imported','MongoDB ofm.prescribes',$2)`,
    [actor.rows[0]?.id ?? null, JSON.stringify(summary)]);
  await client.query('COMMIT');
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  client.release();
  await pool.end();
  await rm(tempDir, { recursive: true, force: true });
}
