import 'dotenv/config';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';

type MongoValue=string|number|null|{$oid?:string;$date?:string|number};
type RequestDoc=Record<string,unknown>&{_id?:MongoValue;uid?:unknown;staffID?:unknown;requests?:unknown;timeStamp?:unknown;type?:unknown;status?:unknown;oid?:unknown};
const connectionString=process.env.DATABASE_URL;if(!connectionString)throw new Error('DATABASE_URL is required');
const mongoUri=process.env.MONGODB_URI??'mongodb://127.0.0.1:27017';
const mongoExport=process.env.MONGOEXPORT_PATH??(process.platform==='win32'?'C:\\Program Files\\MongoDB\\Server\\7.0\\bin\\mongoexport.exe':'mongoexport');
const tempDir=await mkdtemp(path.join(os.tmpdir(),'hospital-patient-requests-'));const pool=new pg.Pool({connectionString});
function exportRequests():Promise<void>{const out=path.join(tempDir,'requests.json');return new Promise((resolve,reject)=>{const child=spawn(mongoExport,['--uri',mongoUri,'--db=ofm','--collection=requests','--jsonArray',`--out=${out}`],{stdio:'ignore'});child.once('error',reject);child.once('exit',code=>code===0?resolve():reject(new Error(`mongoexport failed for ofm.requests (exit ${code})`)))})}
function text(value:unknown):string{if(value==null)return'';if(typeof value==='string'||typeof value==='number')return String(value).trim();if(typeof value==='object'){const candidate=value as {$oid?:unknown;$date?:unknown};if(candidate.$oid!==undefined)return String(candidate.$oid).trim();if(candidate.$date!==undefined)return String(candidate.$date).trim()}return''}
function objectId(value:unknown):string{const raw=text(value).toLowerCase();return /^[a-f0-9]{24}$/.test(raw)?raw:''}
function sourceKey(documentId:string,uid:string,oid:string,index:number):string{return objectId(documentId)||createHash('sha256').update(`${uid}:${oid}:${index}`).digest('hex').slice(0,24)}
const client=await pool.connect();try{
 await exportRequests();const docs=JSON.parse(await readFile(path.join(tempDir,'requests.json'),'utf8')) as RequestDoc[];
 const target=await client.query<{name:string;port:string}>("SELECT current_database() AS name,current_setting('port') AS port");if(target.rows[0]?.name!=='hospital_local_2026'||target.rows[0]?.port!=='5433')throw new Error('Refusing to import requests into an unexpected PostgreSQL target');
 const patientResult=await client.query<{id:string;mongo_id:string}>('SELECT id,mongo_id FROM patients WHERE mongo_id IS NOT NULL');const patients=new Map(patientResult.rows.map(row=>[row.mongo_id.trim().toLowerCase(),row]));
 const staffResult=await client.query<{id:string;mongo_id:string|null;full_name:string}>('SELECT id,mongo_id,full_name FROM staff');const staff=new Map<string,typeof staffResult.rows[number]>();for(const row of staffResult.rows){if(row.mongo_id)staff.set(row.mongo_id.trim().toLowerCase(),row);if(row.full_name.trim())staff.set(row.full_name.trim().toLowerCase(),row)}
 await client.query('BEGIN');let imported=0,updated=0,unmatchedPatients=0,unmatchedStaff=0,missingUid=0;
 for(let index=0;index<docs.length;index++){const doc=docs[index]!;const uid=text(doc.uid).toLowerCase();const staffReference=text(doc.staffID);const patient=patients.get(uid);const clinician=staff.get(staffReference.toLowerCase());if(!uid)missingUid++;if(uid&&!patient)unmatchedPatients++;if(staffReference&&!clinician)unmatchedStaff++;
  const saved=await client.query(`INSERT INTO mongo_patient_requests(patient_id,patient_mongo_id,staff_id,staff_reference,staff_name_snapshot,mongo_document_id,mongo_oid,source_key,requests,time_stamp,request_type,status,source_data)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)
   ON CONFLICT(source_key) DO UPDATE SET patient_id=EXCLUDED.patient_id,patient_mongo_id=EXCLUDED.patient_mongo_id,staff_id=EXCLUDED.staff_id,staff_reference=EXCLUDED.staff_reference,staff_name_snapshot=EXCLUDED.staff_name_snapshot,mongo_document_id=EXCLUDED.mongo_document_id,mongo_oid=EXCLUDED.mongo_oid,requests=EXCLUDED.requests,time_stamp=EXCLUDED.time_stamp,request_type=EXCLUDED.request_type,status=EXCLUDED.status,source_data=EXCLUDED.source_data,updated_at=now() RETURNING (xmax=0) AS inserted`,[patient?.id??null,uid,clinician?.id??null,staffReference,clinician?.full_name??staffReference,objectId(doc._id),text(doc.oid),sourceKey(text(doc._id),uid,text(doc.oid),index),text(doc.requests),text(doc.timeStamp),text(doc.type),text(doc.status),JSON.stringify(doc)]);
  if(saved.rows[0]?.inserted)imported++;else updated++;
 }
 const actor=await client.query<{id:string}>(`SELECT s.id FROM staff s JOIN staff_roles sr ON sr.staff_id=s.id JOIN roles r ON r.id=sr.role_id WHERE s.active AND lower(r.name)='super admin' ORDER BY s.created_at LIMIT 1`);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'patient.requests_mongo_imported','MongoDB ofm.requests',$2)`,[actor.rows[0]?.id??null,JSON.stringify({documents:docs.length,imported,updated,unmatchedPatients,unmatchedStaff,missingUid})]);await client.query('COMMIT');console.log(JSON.stringify({documents:docs.length,imported,updated,unmatchedPatients,unmatchedStaff,missingUid},null,2));
}catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release();await pool.end();await rm(tempDir,{recursive:true,force:true})}
