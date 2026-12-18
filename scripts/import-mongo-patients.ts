import 'dotenv/config';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoPatient = Record<string, unknown> & { _id?: { $oid?: string } | string; name?: unknown; hop?: unknown; dateOfBirth?: unknown; sex?: unknown; phone?: unknown };

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-mongo-patients-'));
const exportFile = path.join(tempDir, 'patients.json');
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe'
  : 'mongoexport');
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const pool = new pg.Pool({ connectionString });

function exportPatients(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', '--collection=patients', '--jsonArray', `--out=${exportFile}`], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`mongoexport exited with code ${code}`)));
  });
}

function mongoId(patient: MongoPatient): string {
  const value = typeof patient._id === 'string' ? patient._id : patient._id?.$oid;
  if (!value) throw new Error('A patient document is missing its MongoDB _id');
  return value;
}

function stringValue(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function validIsoDate(value: unknown): string | null {
  const match = typeof value === 'string' ? /^(\d{4}-\d{2}-\d{2})(?:T.*)?$/.exec(value.trim()) : null;
  if (!match) return null;
  const date = new Date(`${match[1]}T00:00:00.000Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== match[1] ? null : match[1]!;
}

function mongoCreatedAt(value: unknown): string | null {
  const raw = stringValue(value);
  if (!raw) return null;
  const numeric = /^\d{10,13}$/.test(raw) ? Number(raw) : null;
  const date = numeric === null ? new Date(raw) : new Date(raw.length === 10 ? numeric * 1000 : numeric);
  return Number.isNaN(date.valueOf()) ? null : date.toISOString();
}

function numericAge(value: unknown): number | null {
  const raw = stringValue(value);
  if (!raw || !/^\d+(?:\.\d+)?$/.test(raw)) return null;
  const age = Number(raw);
  return Number.isFinite(age) && age >= 0 && age <= 130 ? age : null;
}

function ageType(value: unknown): string | null {
  const type = stringValue(value).toLowerCase();
  return ['days','weeks','months','years'].includes(type) ? type : null;
}

try {
  await exportPatients();
  const patients = JSON.parse(await readFile(exportFile, 'utf8')) as MongoPatient[];
  const client = await pool.connect();
  let unsupportedDateCount = 0;
  let missingMongoCreatedAt = 0;
  try {
    await client.query('BEGIN');
    for (const patient of patients) {
      const id = mongoId(patient);
      const dob = stringValue(patient.dateOfBirth);
      const dateOfBirth = dob ? validIsoDate(dob) : null;
      if (dob && !dateOfBirth) unsupportedDateCount += 1;
      const createdAt = mongoCreatedAt(patient.timeStamp ?? patient.timestamp);
      if (!createdAt) missingMongoCreatedAt += 1;
      await client.query(`INSERT INTO patients(mongo_id,mongo_data,patient_number,full_name,date_of_birth,sex,phone,address,age,age_type,religion,next_of_kin,next_of_kin_phone,created_at)
        VALUES($1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,COALESCE(NULLIF($14,'')::timestamptz,now()))
        ON CONFLICT(mongo_id) WHERE mongo_id IS NOT NULL DO UPDATE SET
          mongo_data=EXCLUDED.mongo_data,full_name=EXCLUDED.full_name,date_of_birth=EXCLUDED.date_of_birth,
          sex=EXCLUDED.sex,phone=EXCLUDED.phone,address=EXCLUDED.address,age=EXCLUDED.age,age_type=EXCLUDED.age_type,
          religion=EXCLUDED.religion,next_of_kin=EXCLUDED.next_of_kin,next_of_kin_phone=EXCLUDED.next_of_kin_phone,
          created_at=COALESCE(NULLIF($14,'')::timestamptz,patients.created_at)`, [
        id, JSON.stringify(patient), `MONGO-${id}`, stringValue(patient.name) || 'Unknown patient',
        dateOfBirth, stringValue(patient.sex).toLowerCase().replace(/^./, c => c.toUpperCase()), stringValue(patient.phone),
        stringValue(patient.address), numericAge(patient.age), ageType(patient.AgeType), stringValue(patient.religion),
        stringValue(patient.nextOfKin), stringValue(patient.nextOfKinPhone), createdAt ?? '',
      ]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  console.log(`Imported ${patients.length} ofm.patients records, including MongoDB card creation timestamps; ${missingMongoCreatedAt} records had no usable creation timestamp. Original MongoDB documents and _id values are preserved; ${unsupportedDateCount} non-ISO birth date(s) remain in mongo_data and were not converted.`);
} finally {
  await pool.end();
  await rm(tempDir, { recursive: true, force: true });
}
