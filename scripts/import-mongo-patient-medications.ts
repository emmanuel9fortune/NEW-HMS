import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { assertMigrationTarget } from './assert-migration-target.ts';

type MongoValue=string|number|null|{$oid?:string};
type MedicationEntry=Record<string,unknown>&{_id?:MongoValue;timeStamp?:unknown;medication?:unknown;dosage?:unknown;route?:unknown;oxygen?:unknown;staffID?:unknown;remark?:unknown};
type MedicationDoc=Record<string,unknown>&{_id?:MongoValue;uid?:unknown;medications?:MedicationEntry[]};
const connectionString=process.env.DATABASE_URL;if(!connectionString)throw new Error('DATABASE_URL is required');
const mongoUri=process.env.MONGODB_URI??'mongodb://127.0.0.1:27017';
const mongoExport=process.env.MONGOEXPORT_PATH??(process.platform==='win32'?'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe':'mongoexport');
const tempDir=await mkdtemp(path.join(os.tmpdir(),'hospital-patient-medications-'));const pool=new pg.Pool({connectionString});
function exportMedications():Promise<void>{const out=path.join(tempDir,'medications.json');return new Promise((resolve,reject)=>{const child=spawn(mongoExport,['--uri',mongoUri,'--db=ofm','--collection=medications','--jsonArray',`--out=${out}`],{stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`mongoexport failed for ofm.medications (exit ${code})`)))})}
function text(value:unknown):string{if(value==null)return'';if(typeof value==='string'||typeof value==='number')return String(value).trim();if(typeof value==='object'&&'$oid'in value)return String((value as {$oid:unknown}).$oid).trim();return''}
function objectId(value:unknown):string{const raw=text(value).toLowerCase();return /^[a-f0-9]{24}$/.test(raw)?raw:''}
function entryId(parentId:string,uid:string,entry:MedicationEntry,index:number):string{return objectId(entry._id)||createHash('sha256').update(`${parentId||uid}:${index}`).digest('hex').slice(0,24)}
const client=await pool.connect();try{
 await exportMedications();const docs=JSON.parse(await readFile(path.join(tempDir,'medications.json'),'utf8')) as MedicationDoc[];
 const sourceEntries=docs.reduce((total,doc)=>total+(Array.isArray(doc.medications)?doc.medications.length:0),0);let skippedRowsMissingUid=0;
 await assertMigrationTarget(client);
 const patientResult=await client.query<{id:string;mongo_id:string}>('SELECT id,mongo_id FROM patients WHERE mongo_id IS NOT NULL');const patients=new Map(patientResult.rows.map(row=>[row.mongo_id.trim().toLowerCase(),row]));
 const staffResult=await client.query<{id:string;mongo_id:string|null;full_name:string}>('SELECT id,mongo_id,full_name FROM staff');const staff=new Map<string,typeof staffResult.rows[number]>();for(const row of staffResult.rows){if(row.mongo_id)staff.set(row.mongo_id.trim().toLowerCase(),row);if(row.full_name.trim())staff.set(row.full_name.trim().toLowerCase(),row)}
 await client.query('BEGIN');let imported=0,updated=0,unmatchedPatients=0,unmatchedStaff=0,missingUid=0,archivedDocumentsWithoutUid=0;
 for(const doc of docs){const uid=text(doc.uid).toLowerCase();const parentId=objectId(doc._id);if(!uid){missingUid++;skippedRowsMissingUid+=Array.isArray(doc.medications)?doc.medications.length:0;const sourceId=parentId||`sha256:${createHash('sha256').update(JSON.stringify(doc)).digest('hex')}`;await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document) VALUES('ofm','medications',$1,'medication source has no patient UID',$2::jsonb) ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[sourceId,JSON.stringify(doc)]);archivedDocumentsWithoutUid++;continue}const patient=patients.get(uid);const rows=Array.isArray(doc.medications)?doc.medications:[];
  for(let index=0;index<rows.length;index++){const item=rows[index]!;const staffReference=text(item.staffID);const clinician=staff.get(staffReference.toLowerCase());const saved=await client.query(`INSERT INTO patient_medications(patient_id,patient_mongo_id,source_document_mongo_id,source_entry_mongo_id,time_stamp,medication,dosage,route,oxygen,staff_id,staff_reference,staff_name_snapshot,remark,source_data)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb) ON CONFLICT(source_entry_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,source_document_mongo_id=EXCLUDED.source_document_mongo_id,time_stamp=EXCLUDED.time_stamp,medication=EXCLUDED.medication,dosage=EXCLUDED.dosage,route=EXCLUDED.route,oxygen=EXCLUDED.oxygen,staff_id=EXCLUDED.staff_id,staff_reference=EXCLUDED.staff_reference,staff_name_snapshot=EXCLUDED.staff_name_snapshot,remark=EXCLUDED.remark,source_data=EXCLUDED.source_data,updated_at=now() RETURNING (xmax=0) AS inserted`,[patient?.id??null,uid,parentId||null,entryId(parentId,uid,item,index),text(item.timeStamp),text(item.medication),text(item.dosage),text(item.route),text(item.oxygen),clinician?.id??null,staffReference.slice(0,120),clinician?.full_name??(staffReference||'Unknown staff'),text(item.remark),JSON.stringify(item)]);if(saved.rows[0]?.inserted)imported++;else updated++;if(!patient)unmatchedPatients++;if(!clinician)unmatchedStaff++}
 }
 const actor=await client.query<{id:string}>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'medications.mongo_imported','MongoDB ofm.medications',$2)`,[actor.rows[0]?.id??null,JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedStaff,missingUid})]);await client.query('COMMIT');console.log(JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,unmatchedStaff,missingUid},null,2));
}catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release();await pool.end();await rm(tempDir,{recursive:true,force:true})}
