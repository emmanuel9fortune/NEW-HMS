import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoValue=string|number|null|{$oid?:string};
type UrineEntry=Record<string,unknown>&{_id?:MongoValue;date?:unknown;input?:unknown;output?:unknown;sign?:unknown;remark?:unknown};
type UrineDoc=Record<string,unknown>&{_id?:MongoValue;uid?:unknown;urine?:UrineEntry[]};
const connectionString=process.env.DATABASE_URL;if(!connectionString)throw new Error('DATABASE_URL is required');
const mongoUri=process.env.MONGODB_URI??'mongodb://127.0.0.1:27017';
const mongoExport=process.env.MONGOEXPORT_PATH??(process.platform==='win32'?'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe':'mongoexport');
const tempDir=await mkdtemp(path.join(os.tmpdir(),'hospital-patient-urine-'));const pool=new pg.Pool({connectionString});
function exportUrine():Promise<void>{const out=path.join(tempDir,'urines.json');return new Promise((resolve,reject)=>{const child=spawn(mongoExport,['--uri',mongoUri,'--db=ofm','--collection=urines','--jsonArray',`--out=${out}`],{stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`mongoexport failed for ofm.urines (exit ${code})`)))})}
function text(value:unknown):string{if(value==null)return'';if(typeof value==='string'||typeof value==='number')return String(value).trim();if(typeof value==='object'&&'$oid'in value)return String((value as {$oid:unknown}).$oid).trim();return''}
function objectId(value:unknown):string{const raw=text(value).toLowerCase();return /^[a-f0-9]{24}$/.test(raw)?raw:''}
function entryId(parentId:string,uid:string,entry:UrineEntry,index:number):string{return objectId(entry._id)||createHash('sha256').update(`${parentId||uid}:${index}`).digest('hex').slice(0,24)}
const client=await pool.connect();try{
 await exportUrine();const docs=JSON.parse(await readFile(path.join(tempDir,'urines.json'),'utf8')) as UrineDoc[];const sourceEntries=docs.reduce((total,doc)=>total+(Array.isArray(doc.urine)?doc.urine.length:0),0);let skippedRowsMissingUid=0;
 const target=await client.query<{name:string;port:string}>("SELECT current_database() AS name,current_setting('port') AS port");if(target.rows[0]?.name!=='hospital_local_2026'||target.rows[0]?.port!=='5433')throw new Error('Refusing to import urine records into an unexpected PostgreSQL target');
 const patientResult=await client.query<{id:string;mongo_id:string}>('SELECT id,mongo_id FROM patients WHERE mongo_id IS NOT NULL');const patients=new Map(patientResult.rows.map(row=>[row.mongo_id.trim().toLowerCase(),row]));
 await client.query('BEGIN');let imported=0,updated=0,unmatchedPatients=0,missingUid=0,archivedDocumentsWithoutUid=0;
 for(const doc of docs){const uid=text(doc.uid).toLowerCase();const parentId=objectId(doc._id);if(!uid){missingUid++;skippedRowsMissingUid+=Array.isArray(doc.urine)?doc.urine.length:0;const sourceId=parentId||`sha256:${createHash('sha256').update(JSON.stringify(doc)).digest('hex')}`;await client.query(`INSERT INTO mongo_import_archive(source_database,source_collection,source_mongo_id,archive_reason,source_document) VALUES('ofm','urines',$1,'urine source has no patient UID',$2::jsonb) ON CONFLICT(source_database,source_collection,source_mongo_id) DO UPDATE SET archive_reason=EXCLUDED.archive_reason,source_document=EXCLUDED.source_document,updated_at=now()`,[sourceId,JSON.stringify(doc)]);archivedDocumentsWithoutUid++;continue}const patient=patients.get(uid);const rows=Array.isArray(doc.urine)?doc.urine:[];
  for(let index=0;index<rows.length;index++){const item=rows[index]!;const saved=await client.query(`INSERT INTO patient_urine_records(patient_id,patient_mongo_id,source_document_mongo_id,source_entry_mongo_id,recorded_at_text,input,output,sign,remark,source_data)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb) ON CONFLICT(source_entry_mongo_id) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,source_document_mongo_id=EXCLUDED.source_document_mongo_id,recorded_at_text=EXCLUDED.recorded_at_text,input=EXCLUDED.input,output=EXCLUDED.output,sign=EXCLUDED.sign,remark=EXCLUDED.remark,source_data=EXCLUDED.source_data,updated_at=now() RETURNING (xmax=0) AS inserted`,[patient?.id??null,uid,parentId||null,entryId(parentId,uid,item,index),text(item.date),text(item.input),text(item.output),text(item.sign),text(item.remark),JSON.stringify(item)]);if(saved.rows[0]?.inserted)imported++;else updated++;if(!patient)unmatchedPatients++}
 }
 const actor=await client.query<{id:string}>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'urine.mongo_imported','MongoDB ofm.urines',$2)`,[actor.rows[0]?.id??null,JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,missingUid})]);await client.query('COMMIT');console.log(JSON.stringify({documents:docs.length,sourceEntries,imported,updated,skippedRowsMissingUid,archivedDocumentsWithoutUid,unmatchedPatients,missingUid},null,2));
}catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release();await pool.end();await rm(tempDir,{recursive:true,force:true})}
