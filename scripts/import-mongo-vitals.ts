import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoValue = string | number | null | { $oid?: string; $date?: string | number | { $numberLong?: string }; $numberLong?: string };
type Vital = Record<string, unknown> & { _id?: MongoValue; date?: unknown; BP?: unknown; pulse?: unknown; temperature?: unknown; height?: unknown; weight?: unknown; BMI?: unknown; spo?: unknown; oxygen?: unknown; repiratory?: unknown; RBS?: unknown; staffID?: unknown };
type VitalsDoc = Record<string, unknown> & { _id?: MongoValue; uid?: unknown; vitals?: Vital[] };
const connectionString=process.env.DATABASE_URL;
if(!connectionString)throw new Error('DATABASE_URL is required');
const mongoUri=process.env.MONGODB_URI??'mongodb://127.0.0.1:27017';
const mongoExport=process.env.MONGOEXPORT_PATH??(process.platform==='win32'?'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe':'mongoexport');
const tempDir=await mkdtemp(path.join(os.tmpdir(),'hospital-patient-vitals-'));
const pool=new pg.Pool({connectionString});
function exportVitals():Promise<void>{const out=path.join(tempDir,'vitals.json');return new Promise((resolve,reject)=>{const child=spawn(mongoExport,['--uri',mongoUri,'--db=ofm','--collection=vitals','--jsonArray',`--out=${out}`],{stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`mongoexport failed for ofm.vitals (exit ${code})`)))})}
function text(value:unknown):string{if(value==null)return'';if(typeof value==='string'||typeof value==='number')return String(value).trim();if(typeof value==='object'&&'$oid'in value)return String((value as {$oid:unknown}).$oid).trim();return''}
function objectId(value:unknown):string{const raw=text(value).toLowerCase();return /^[a-f0-9]{24}$/.test(raw)?raw:''}
function sourceEntryId(parentId:string,uid:string,vital:Vital,index:number):string{return objectId(vital._id)||createHash('sha256').update(`${parentId||uid}:${index}`).digest('hex').slice(0,24)}
function numeric(value:unknown):number|null{if(value==null||value==='')return null;const parsed=typeof value==='number'?value:Number(String(value).replace(/,/g,'').trim());return Number.isFinite(parsed)&&Math.abs(parsed)<1_000_000_000?parsed:null}
const client=await pool.connect();
try{
 await exportVitals();const docs=JSON.parse(await readFile(path.join(tempDir,'vitals.json'),'utf8')) as VitalsDoc[];
 const sourceEntries=docs.reduce((total,doc)=>total+(Array.isArray(doc.vitals)?doc.vitals.length:0),0);let skippedRowsMissingUid=0;
 const target=await client.query<{name:string;port:string}>("SELECT current_database() AS name,current_setting('port') AS port");if(target.rows[0]?.name!=='hospital_local_2026'||target.rows[0]?.port!=='5433')throw new Error('Refusing to import patient vitals into an unexpected PostgreSQL target');
 const patientsResult=await client.query<{id:string;mongo_id:string}>('SELECT id,mongo_id FROM patients WHERE mongo_id IS NOT NULL');const patients=new Map(patientsResult.rows.map(row=>[row.mongo_id.toLowerCase(),row]));
 const staffResult=await client.query<{id:string;mongo_id:string;full_name:string}>('SELECT id,mongo_id,full_name FROM staff');const staff=new Map<string,typeof staffResult.rows[number]>();for(const row of staffResult.rows){if(row.mongo_id)staff.set(row.mongo_id.toLowerCase(),row);if(row.full_name.trim())staff.set(row.full_name.trim().toLowerCase(),row)}
 await client.query('BEGIN');let imported=0,updated=0,unmatchedPatients=0,unmatchedStaff=0,invalidNumericValues=0,missingUid=0,archivedDocumentsWithoutUid=0;
 for(const doc of docs){const uid=text(doc.uid).toLowerCase();const parentId=objectId(doc._id);if(!uid){missingUid++;skippedRowsMissingUid+=Array.isArray(doc.vitals)?doc.vitals.length:0;const sourceId=parentId||`sha256:${createHash('sha256').update(JSON.stringify(doc)).digest('hex')}`;await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document) VALUES('ofm','vitals',$1,'vitals source has no patient UID',$2::jsonb) ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[sourceId,JSON.stringify(doc)]);archivedDocumentsWithoutUid++;continue}const patient=patients.get(uid);const rows=Array.isArray(doc.vitals)?doc.vitals:[];
  for(let index=0;index<rows.length;index++){const vital=rows[index]!;const staffReference=text(vital.staffID);const staffLookup=staffReference.toLowerCase();const clinician=staff.get(staffLookup);const staffMongoId=clinician?.mongo_id??objectId(staffReference);const numericFields=[vital.pulse,vital.temperature,vital.height,vital.weight,vital.BMI,vital.spo,vital.oxygen,vital.repiratory,vital.RBS];const values=numericFields.map(numeric);invalidNumericValues+=numericFields.filter((v,i)=>v!=null&&v!==''&&values[i]===null).length;
   const result=await client.query(`INSERT INTO patient_vitals(patient_id,patient_mongo_id,source_document_mongo_id,source_entry_mongo_id,recorded_at_text,blood_pressure,pulse,temperature,height,weight,bmi,spo,oxygen,respiratory,rbs,staff_id,staff_mongo_id,staff_name_snapshot,source_data)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
    ON CONFLICT(source_entry_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,source_document_mongo_id=EXCLUDED.source_document_mongo_id,recorded_at_text=EXCLUDED.recorded_at_text,blood_pressure=EXCLUDED.blood_pressure,pulse=EXCLUDED.pulse,temperature=EXCLUDED.temperature,height=EXCLUDED.height,weight=EXCLUDED.weight,bmi=EXCLUDED.bmi,spo=EXCLUDED.spo,oxygen=EXCLUDED.oxygen,respiratory=EXCLUDED.respiratory,rbs=EXCLUDED.rbs,staff_id=EXCLUDED.staff_id,staff_mongo_id=EXCLUDED.staff_mongo_id,staff_name_snapshot=EXCLUDED.staff_name_snapshot,source_data=EXCLUDED.source_data,updated_at=now()
    RETURNING (xmax=0) AS inserted`,[patient?.id??null,uid,parentId||null,sourceEntryId(parentId,uid,vital,index),text(vital.date),text(vital.BP),...values,clinician?.id??null,staffMongoId,clinician?.full_name??(staffReference||'Unknown staff'),JSON.stringify(vital)]);
   if(result.rows[0]?.inserted)imported++;else updated++;if(!patient)unmatchedPatients++;if(!clinician)unmatchedStaff++;
  }
 }
 const actor=await client.query<{id:string}>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);
 await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'vitals.mongo_imported','MongoDB ofm.vitals',$2)`,[actor.rows[0]?.id??null,JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedStaff,invalidNumericValues,missingUid})]);await client.query('COMMIT');
 console.log(JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedStaff,invalidNumericValues,missingUid},null,2));
}catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release();await pool.end();await rm(tempDir,{recursive:true,force:true})}
