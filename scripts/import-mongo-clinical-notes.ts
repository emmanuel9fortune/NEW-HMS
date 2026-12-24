import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoValue = string | number | null | { $oid?: string; $date?: string | number | { $numberLong?: string }; $numberLong?: string };
type ClinicalNote = Record<string, unknown> & { _id?: MongoValue; date?: MongoValue; note?: unknown; staffID?: MongoValue };
type ClinicalDoc = Record<string, unknown> & { _id?: MongoValue; uid?: unknown; clinicalnote?: ClinicalNote[] };
type AntenatalDoc = Record<string, unknown> & { _id?: MongoValue; id?: unknown; basic?: unknown; silver?: unknown; gold?: unknown };
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32' ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe' : 'mongoexport');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-clinical-notes-'));
const pool = new pg.Pool({ connectionString });
function exportCollection(collection: string): Promise<void> {
  const out = path.join(tempDir, `${collection}.json`);
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', `--collection=${collection}`, '--jsonArray', `--out=${out}`], { stdio: 'ignore' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`mongoexport failed for ofm.${collection} (exit ${code})`)));
  });
}
function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
  if (typeof value === 'object' && '$oid' in value) return String((value as {$oid: unknown}).$oid).trim();
  if (typeof value === 'object' && '$numberLong' in value) return String((value as {$numberLong: unknown}).$numberLong).trim();
  return '';
}
function objectId(value: unknown): string {
  const raw = text(value).toLowerCase();
  return /^[a-f0-9]{24}$/.test(raw) ? raw : '';
}
function entryId(parentId: string, note: ClinicalNote, index: number): string {
  const original = objectId(note._id);
  if (original) return original;
  return createHash('sha256').update(`${parentId}:${index}`).digest('hex').slice(0, 24);
}
function dateValue(value: unknown): string | null {
  let raw: unknown = value;
  if (raw && typeof raw === 'object' && '$date' in raw) raw = (raw as {$date: unknown}).$date;
  if (raw && typeof raw === 'object' && '$numberLong' in raw) raw = Number((raw as {$numberLong: string}).$numberLong);
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const date = new Date(raw);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}
function amount(value: unknown, tier: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1_000_000_000) throw new Error(`Invalid antenatal ${tier} price in ofm.antenatsubs`);
  return n;
}
const client = await pool.connect();
try {
  await exportCollection('clinicalnotes');
  await exportCollection('antenatsubs');
  const clinicalDocs = JSON.parse(await readFile(path.join(tempDir, 'clinicalnotes.json'), 'utf8')) as ClinicalDoc[];
  const antenatalDocs = JSON.parse(await readFile(path.join(tempDir, 'antenatsubs.json'), 'utf8')) as AntenatalDoc[];
  const sourceNotes=clinicalDocs.reduce((total,doc)=>total+(Array.isArray(doc.clinicalnote)?doc.clinicalnote.length:0),0);
  const target = await client.query<{name: string; port: string}>("SELECT current_database() AS name,current_setting('port') AS port");
  if (target.rows[0]?.name !== 'hospital_local_2026' || target.rows[0]?.port !== '5433') throw new Error('Refusing to import clinical notes into an unexpected PostgreSQL target');
  const staffRows = await client.query<{id: string; mongo_id: string; full_name: string}>('SELECT id,mongo_id,full_name FROM staff WHERE mongo_id IS NOT NULL');
  const staffByMongo = new Map(staffRows.rows.map(row => [row.mongo_id.toLowerCase(), row]));
  await client.query('BEGIN');
  let importedNotes = 0, updatedNotes = 0, unmatchedPatients = 0, unmatchedDoctors = 0, missingPatientUid = 0, skippedNotesWithoutUid=0,archivedDocumentsWithoutUid=0;
  for (const doc of clinicalDocs) {
    const patientMongoId = text(doc.uid).toLowerCase();
    const parentId = objectId(doc._id);
    if (!patientMongoId) {
      missingPatientUid++;skippedNotesWithoutUid+=Array.isArray(doc.clinicalnote)?doc.clinicalnote.length:0;
      const sourceId=objectId(doc._id)||`sha256:${createHash('sha256').update(JSON.stringify(doc)).digest('hex')}`;
      await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document)
        VALUES('ofm','clinicalnotes',$1,'clinical source has no patient UID',$2::jsonb)
        ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[sourceId,JSON.stringify(doc)]);
      archivedDocumentsWithoutUid++;continue;
    }
    const patientResult = await client.query<{id: string}>('SELECT id FROM patients WHERE mongo_id=$1 LIMIT 1', [patientMongoId]);
    const patientId = patientResult.rows[0]?.id ?? null;
    const notes = Array.isArray(doc.clinicalnote) ? doc.clinicalnote : [];
    for (let index = 0; index < notes.length; index++) {
      const note = notes[index]!;
      const doctorMongoId = text(note.staffID).toLowerCase();
      const doctor = staffByMongo.get(doctorMongoId);
      const sourceEntryId = entryId(parentId || patientMongoId, note, index);
      const sourceDocId = parentId || null;
      const noteText = typeof note.note === 'string' ? note.note : note.note == null ? '' : JSON.stringify(note.note);
      const saved = await client.query(`INSERT INTO patient_clinical_notes
        (patient_id,patient_mongo_id,doctor_staff_id,doctor_mongo_id,doctor_name_snapshot,source_document_mongo_id,source_entry_mongo_id,note_at,note_text,source_data)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
        ON CONFLICT(source_entry_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,
          doctor_staff_id=EXCLUDED.doctor_staff_id,doctor_mongo_id=EXCLUDED.doctor_mongo_id,doctor_name_snapshot=EXCLUDED.doctor_name_snapshot,
          source_document_mongo_id=EXCLUDED.source_document_mongo_id,note_at=EXCLUDED.note_at,note_text=EXCLUDED.note_text,source_data=EXCLUDED.source_data,updated_at=now()
        RETURNING (xmax=0) AS inserted`, [patientId,patientMongoId,doctor?.id??null,doctorMongoId,doctor?.full_name??(doctorMongoId?`Staff ${doctorMongoId}`:'Unknown doctor'),sourceDocId,sourceEntryId,dateValue(note.date),noteText,JSON.stringify(note)]);
      if (saved.rows[0]?.inserted) importedNotes++; else updatedNotes++;
      if (!patientId) unmatchedPatients++;
      if (!doctor) unmatchedDoctors++;
    }
  }
  let antenatalImported = 0;
  for (const doc of antenatalDocs) {
    const id = objectId(doc._id);
    if (!id) throw new Error('An ofm.antenatsubs record has a missing or invalid MongoDB _id');
    const prices = {basic: amount(doc.basic, 'basic'), silver: amount(doc.silver, 'silver'), gold: amount(doc.gold, 'gold')};
    for (const tier of ['basic','silver','gold'] as const) {
      const result = await client.query('UPDATE antenatal_package_prices SET price_ngn=$2,source_mongo_id=$3,source_legacy_id=$4,updated_at=now() WHERE tier=$1 RETURNING tier',[tier,prices[tier],id,text(doc.id).slice(0,120)]);
      if (result.rowCount) antenatalImported++;
    }
  }
  const actor = await client.query<{id:string}>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'clinical.mongo_imported','MongoDB ofm',$2)`,[actor.rows[0]?.id??null,JSON.stringify({clinicalDocuments:clinicalDocs.length,sourceNotes,importedNotes,updatedNotes,skippedNotesWithoutUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedDoctors,missingPatientUid,antenatalDocuments:antenatalDocs.length,antenatalPricesUpdated:antenatalImported})]);
  await client.query('COMMIT');
  console.log(JSON.stringify({clinicalDocuments:clinicalDocs.length,sourceNotes,importedNotes,updatedNotes,skippedNotesWithoutUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedDoctors,missingPatientUid,antenatalDocuments:antenatalDocs.length,antenatalPricesUpdated:antenatalImported},null,2));
} catch (error) {
  await client.query('ROLLBACK').catch(()=>undefined);
  throw error;
} finally {
  client.release();
  await pool.end();
  await rm(tempDir,{recursive:true,force:true});
}
