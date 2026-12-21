import 'dotenv/config';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { hashPasskey, lookupPasskey } from '../apps/server/src/passkeys.js';
import { isStoredMediaUrl, persistImageDataUrl, storedMediaPath } from '../apps/server/src/media-storage.js';

type MongoStaff = Record<string, unknown> & { _id?: { $oid?: string } | string };
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const mongoUri = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const mongoExport = process.env.MONGOEXPORT_PATH ?? (process.platform === 'win32'
  ? 'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe'
  : 'mongoexport');
const tempDir = await mkdtemp(path.join(os.tmpdir(), 'hospital-mongo-staff-'));
const exportFile = path.join(tempDir, 'staffs.json');
const pool = new pg.Pool({ connectionString });

function exportStaff(): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(mongoExport, ['--uri', mongoUri, '--db=ofm', '--collection=staffs', '--jsonArray', `--out=${exportFile}`], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`mongoexport exited with code ${code}`)));
  });
}

function sourceId(staff: MongoStaff): string {
  const raw = typeof staff._id === 'string' ? staff._id : staff._id?.$oid;
  if (!raw || !/^[a-f\d]{24}$/i.test(raw)) throw new Error('A staff document has a missing or invalid MongoDB _id');
  return raw.toLowerCase();
}

function valueText(value: unknown): string {
  if (value == null) return '';
  if (Array.isArray(value)) return value.map(valueText).filter(Boolean).join(', ');
  if (typeof value === 'object') return '';
  return String(value).trim();
}

function dateValue(value: unknown): string | null {
  const raw = typeof value === 'object' && value !== null && '$date' in value
    ? (value as { $date: unknown }).$date : value;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const date = new Date(raw);
  if (Number.isNaN(date.valueOf())) return null;
  return date.toISOString().slice(0, 10);
}

function validPasskey(value: string): boolean {
  return value.length >= 4 && /^[A-Za-z0-9_-]+$/.test(value);
}

async function staffPhotoReference(value: string): Promise<string | null> {
  if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) return persistImageDataUrl(value, 'staffs');
  let filename = '';
  try { filename = path.basename(new URL(value).pathname); } catch { filename = path.basename(value.split(/[?#]/, 1)[0] ?? ''); }
  const reference = `/api/media/staffs/${filename}`;
  if (!isStoredMediaUrl(reference, 'staffs')) return null;
  const file = storedMediaPath('staffs', filename);
  if (!file) return null;
  try { await access(file); return reference; } catch { return null; }
}

try {
  await exportStaff();
  const records = JSON.parse(await readFile(exportFile, 'utf8')) as MongoStaff[];
  if (records.length === 0) throw new Error('ofm.staffs exported no records; no PostgreSQL records were changed');
  const ids = records.map(sourceId);
  if (new Set(ids).size !== ids.length) throw new Error('MongoDB returned duplicate staff _id values; import stopped before writing');

  const passkeyFrequency = new Map<string, number>();
  for (const record of records) {
    const key = valueText(record.passkey);
    if (validPasskey(key)) passkeyFrequency.set(lookupPasskey(key), (passkeyFrequency.get(lookupPasskey(key)) ?? 0) + 1);
  }

  const client = await pool.connect();
  let imported = 0;
  let refreshed = 0;
  let passkeyConflicts = 0;
  let needsPasskey = 0;
  let activeCount = 0;
  let assignedDepartmentRoles = 0;
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ mongo_id: string | null; passkey_lookup: string | null }>(
      'SELECT mongo_id,passkey_lookup FROM staff',
    );
    const existingByMongoId = new Map(existing.rows.filter((row) => row.mongo_id).map((row) => [row.mongo_id!, row]));
    const sourceIds = new Set(ids);
    const reservedLookups = new Set(existing.rows.filter((row) => row.passkey_lookup && (!row.mongo_id || !sourceIds.has(row.mongo_id))).map((row) => row.passkey_lookup!));
    const roleRows = await client.query<{id:string;name:string}>('SELECT id,name FROM roles WHERE system_role=false');
    const roleIdsByName = new Map(roleRows.rows.map((role) => [role.name.toLowerCase(),role.id]));
    for (const record of records) {
      const mongoId = sourceId(record);
      const existingAccount = existingByMongoId.get(mongoId);
      const existingRecord = Boolean(existingAccount);
      const passkey = valueText(record.passkey);
      const passkeyLookup = validPasskey(passkey) ? lookupPasskey(passkey) : null;
      const conflict = !existingRecord && Boolean(passkeyLookup) && ((passkeyFrequency.get(passkeyLookup!) ?? 0) > 1 || reservedLookups.has(passkeyLookup!));
      if (conflict) passkeyConflicts += 1;
      const lookup = existingRecord ? null : !conflict ? passkeyLookup : null;
      if (existingRecord ? !existingAccount?.passkey_lookup : !lookup) needsPasskey += 1;
      const active = /^active$/i.test(valueText(record.status));
      if (active) activeCount += 1;
      const photo = valueText(record.photo);
      const photoDataUrl = await staffPhotoReference(photo);
      const name = valueText(record.name) || 'Unknown staff member';
      const dob = dateValue(record.dob);
      const passkeyHash = lookup ? await hashPasskey(passkey) : null;
      const title = valueText(record.title) || valueText(record.department);
      const departmentRoleName = title.split(/\s+/).filter(Boolean).map((word) => word.charAt(0).toLocaleUpperCase()+word.slice(1)).join(' ');
      let departmentRoleId: string | null = null;
      if (departmentRoleName) {
        departmentRoleId = roleIdsByName.get(departmentRoleName.toLowerCase()) ?? null;
        if (!departmentRoleId) {
          const createdRole = await client.query<{id:string;name:string}>(
            'INSERT INTO roles(name,description) VALUES($1,$2) RETURNING id,name',
            [departmentRoleName,`Imported department role for ${departmentRoleName}. Set permissions in Staff → Roles & access.`],
          );
          departmentRoleId=createdRole.rows[0]!.id;
          roleIdsByName.set(createdRole.rows[0]!.name.toLowerCase(),departmentRoleId);
        }
      }
      const sourceData = { ...record };
      delete sourceData.passkey;
      await client.query(`INSERT INTO staff (
          full_name,passkey_lookup,passkey_hash,active,must_change_passkey,
          department,job_title,date_of_birth,phone_number,email,state_of_origin,lga,nationality,
          qualification,next_of_kin_name,next_of_kin_phone,home_address,referee_guarantor,photo_data_url,
          mongo_id,mongo_source_data)
        VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),NULLIF($7,''),$8,NULLIF($9,''),NULLIF($10,''),
          NULLIF($11,''),NULLIF($12,''),NULLIF($13,''),NULLIF($14,''),NULLIF($15,''),NULLIF($16,''),
          NULLIF($17,''),NULLIF($18,''),$19,$20,$21::jsonb)
        ON CONFLICT (mongo_id) WHERE mongo_id IS NOT NULL DO UPDATE SET
          full_name=EXCLUDED.full_name,active=EXCLUDED.active,department=EXCLUDED.department,job_title=EXCLUDED.job_title,
          date_of_birth=EXCLUDED.date_of_birth,phone_number=EXCLUDED.phone_number,email=EXCLUDED.email,
          state_of_origin=EXCLUDED.state_of_origin,lga=EXCLUDED.lga,nationality=EXCLUDED.nationality,
          qualification=EXCLUDED.qualification,next_of_kin_name=EXCLUDED.next_of_kin_name,
          next_of_kin_phone=EXCLUDED.next_of_kin_phone,home_address=EXCLUDED.home_address,
          referee_guarantor=EXCLUDED.referee_guarantor,photo_data_url=COALESCE(EXCLUDED.photo_data_url,staff.photo_data_url),
          mongo_source_data=EXCLUDED.mongo_source_data,updated_at=now() RETURNING id`, [
        name, lookup, passkeyHash, active, !lookup, valueText(record.department), valueText(record.title), dob,
        valueText(record.phone), valueText(record.email), valueText(record.state), valueText(record.lga),
        valueText(record.nationality), valueText(record.qualifications), valueText(record.nextOfKin),
        valueText(record.nextOfKinPhone), valueText(record.address), valueText(record.referees), photoDataUrl,
        mongoId, JSON.stringify(sourceData),
      ]);
      const staffIdResult = await client.query<{id:string}>('SELECT id FROM staff WHERE mongo_id=$1',[mongoId]);
      if (departmentRoleId) {
        await client.query('DELETE FROM staff_roles WHERE staff_id=$1',[staffIdResult.rows[0]!.id]);
        await client.query('INSERT INTO staff_roles(staff_id,role_id) VALUES($1,$2)',[staffIdResult.rows[0]!.id,departmentRoleId]);
        assignedDepartmentRoles += 1;
      }
      if (existingRecord) refreshed += 1; else imported += 1;
      if (lookup) reservedLookups.add(lookup);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  console.log(`Imported ${imported} new and refreshed ${refreshed} ofm.staffs records; all MongoDB _id values are stored in staff.mongo_id. Assigned ${assignedDepartmentRoles} department roles and created them without permissions. ${needsPasskey} staff account(s) need a unique passkey before sign-in (${passkeyConflicts} new passkey conflicts). ${activeCount} source records were marked active. MongoDB passkeys were not retained in source JSON.`);
} finally {
  await pool.end();
  await rm(tempDir, { recursive: true, force: true });
}
