import { Router } from 'express';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import argon2 from 'argon2';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { authenticate, requireAnyPermission, requirePermission } from './auth.js';
import { audit } from './audit.js';
import { config } from './config.js';
import { pool, query } from './db.js';
import { permissionCatalog } from './permissions.js';
import { generatePasskey, hashPasskey, lookupPasskey } from './passkeys.js';
import { issueSession } from './sessions.js';
import { isStoredMediaUrl, persistImageDataUrl, storedMediaPath } from './media-storage.js';

export const router = Router();
router.get('/health',async(_req,res)=>{try{await pool.query('SELECT 1');return res.json({status:'ready',server:'available',database:'available'})}catch{return res.status(503).json({status:'unavailable',server:'available',database:'unavailable'})}});
const notificationStreams=new Map<import('express').Response,Set<string>>();
const notificationPermissions=(actor:NonNullable<import('express').Request['actor']>)=>[...actor.permissions,...(actor.roles.includes('Super Admin')?['*']:[]),...(/doctor|physician/i.test(`${actor.department??''} ${actor.roles.join(' ')}`)?['notifications:doctor']:[])];
async function publishStaffNotification(input:{eventType:string;title:string;message:string;patientId:string|null;actorId:string;entityType:string;entityId:string;targetPermissions:string[];details?:Record<string,unknown>}){
 const saved=await query(`INSERT INTO app_notifications(event_type,title,message,patient_id,actor_id,entity_type,entity_id,target_permissions,details)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8::text[],$9::jsonb) RETURNING id,event_type,title,message,patient_id,actor_id,entity_type,entity_id,target_permissions,details,created_at`,[input.eventType,input.title,input.message,input.patientId,input.actorId,input.entityType,input.entityId,input.targetPermissions,JSON.stringify(input.details??{})]);
 const row=saved.rows[0];if(!row)return;
 const payload=JSON.stringify(row);for(const [stream,permissions] of notificationStreams){if(!row.target_permissions.includes('*')&&!permissions.has('*')&&!row.target_permissions.some((permission:string)=>permissions.has(permission)))continue;try{stream.write(`event: notification\ndata: ${payload}\n\n`)}catch{notificationStreams.delete(stream)}}
}
router.get('/notifications/stream',authenticate,(req,res)=>{
 res.status(200);res.setHeader('Content-Type','text/event-stream');res.setHeader('Cache-Control','no-cache, no-transform');res.setHeader('Connection','keep-alive');res.setHeader('X-Accel-Buffering','no');res.flushHeaders?.();res.write(': connected\n\n');notificationStreams.set(res,new Set(notificationPermissions(req.actor!)));
 const heartbeat=setInterval(()=>{if(!res.writableEnded)res.write(': keep-alive\n\n')},25_000);
 req.on('close',()=>{clearInterval(heartbeat);notificationStreams.delete(res)});
});
router.get('/notifications',authenticate,async(req,res)=>{
 const limit=Math.min(100,Math.max(1,Number(req.query.limit)||50));
 const result=await query(`SELECT n.id,n.event_type,n.title,n.message,n.patient_id,n.actor_id,n.entity_type,n.entity_id,n.details,n.created_at,
  (r.read_at IS NOT NULL) AS is_read FROM app_notifications n LEFT JOIN staff_notification_reads r ON r.notification_id=n.id AND r.staff_id=$1
  WHERE n.target_permissions && $2::text[] OR '*'=ANY(n.target_permissions) OR '*'=ANY($2::text[])
  ORDER BY n.created_at DESC,n.id DESC LIMIT $3`,[req.actor!.id,notificationPermissions(req.actor!),limit]);
 return res.json(result.rows);
});
router.post('/notifications/:id/read',authenticate,async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid notification id'});
 const result=await query(`INSERT INTO staff_notification_reads(notification_id,staff_id) SELECT id,$2 FROM app_notifications WHERE id=$1 AND (target_permissions && $3::text[] OR '*'=ANY(target_permissions) OR '*'=ANY($3::text[])) ON CONFLICT(notification_id,staff_id) DO NOTHING RETURNING notification_id`,[id.data,req.actor!.id,notificationPermissions(req.actor!)]);
 if(!result.rows[0]){const exists=await query('SELECT 1 FROM app_notifications WHERE id=$1 AND (target_permissions && $2::text[] OR \'*\'=ANY(target_permissions) OR \'*\'=ANY($2::text[]))',[id.data,notificationPermissions(req.actor!)]);if(!exists.rows[0])return res.status(404).json({error:'Notification not found'})}
 return res.json({ok:true});
});
router.post('/notifications/read-all',authenticate,async(req,res)=>{
 await query(`INSERT INTO staff_notification_reads(notification_id,staff_id) SELECT n.id,$1 FROM app_notifications n
  WHERE (n.target_permissions && $2::text[] OR '*'=ANY(n.target_permissions) OR '*'=ANY($2::text[])) AND NOT EXISTS(SELECT 1 FROM staff_notification_reads r WHERE r.notification_id=n.id AND r.staff_id=$1) ON CONFLICT DO NOTHING`,[req.actor!.id,notificationPermissions(req.actor!)]);
 return res.json({ok:true});
});
router.get('/notifications/sidebar-counts',authenticate,async(req,res)=>{
 const result=await query<{section:string;count:string}>(`SELECT section,SUM(CASE WHEN event_type IN ('investigation.requested','prescription.created','consumable.requested') THEN GREATEST(COALESCE(NULLIF(details->>'itemCount','')::integer,1),1) ELSE 1 END)::text AS count FROM (
  SELECT CASE
   WHEN n.event_type='investigation.requested' THEN 'lab_requests'
   WHEN n.event_type='transaction.created' THEN 'transactions'
   WHEN n.event_type='checkout.bill_created' THEN 'checkout'
   WHEN n.event_type='utility.requested' OR (n.event_type='prescription.created' AND n.details->>'workflowStatus'='checkout_pending') THEN 'checkout'
   WHEN (n.event_type='prescription.created' AND n.details->>'workflowStatus'='pharmacy_queue') OR n.event_type IN ('prescription.pharmacy_queued','consumable.pharmacy_queued') THEN 'pharmacy'
   WHEN n.event_type='prescription.created' AND n.details->>'workflowStatus'='awaiting_cashier' THEN 'medication_workflow'
   WHEN n.event_type LIKE 'consumable.%' THEN 'consumable_workflow'
  END AS section,n.event_type,n.details
  FROM app_notifications n LEFT JOIN staff_notification_reads r ON r.notification_id=n.id AND r.staff_id=$1
  WHERE r.read_at IS NULL AND (n.target_permissions && $2::text[] OR '*'=ANY(n.target_permissions) OR '*'=ANY($2::text[]))
 ) visible WHERE section IS NOT NULL GROUP BY section`,[req.actor!.id,notificationPermissions(req.actor!)]);
 return res.json(Object.fromEntries(result.rows.map(row=>[row.section,Number(row.count)])));
});
router.post('/notifications/section/:section/read',authenticate,async(req,res)=>{
  const clauses:Record<string,string>={lab_requests:"n.event_type='investigation.requested'",transactions:"n.event_type='transaction.created'",checkout:"n.event_type IN ('utility.requested','checkout.bill_created') OR (n.event_type='prescription.created' AND n.details->>'workflowStatus'='checkout_pending')",pharmacy:"(n.event_type='prescription.created' AND n.details->>'workflowStatus'='pharmacy_queue') OR n.event_type IN ('prescription.pharmacy_queued','consumable.pharmacy_queued')",medication_workflow:"n.event_type='prescription.created' AND n.details->>'workflowStatus'='awaiting_cashier'",consumable_workflow:"n.event_type LIKE 'consumable.%'"};const clause=clauses[String(req.params.section)];if(!clause)return res.status(400).json({error:'Unknown notification section'});
 await query(`INSERT INTO staff_notification_reads(notification_id,staff_id) SELECT n.id,$1 FROM app_notifications n WHERE (${clause}) AND (n.target_permissions && $2::text[] OR '*'=ANY(n.target_permissions) OR '*'=ANY($2::text[])) AND NOT EXISTS(SELECT 1 FROM staff_notification_reads r WHERE r.notification_id=n.id AND r.staff_id=$1) ON CONFLICT DO NOTHING`,[req.actor!.id,notificationPermissions(req.actor!)]);return res.json({ok:true});
});
router.get('/media/:folder/:filename',authenticate,async(req,res)=>{
 const folder=req.params.folder;
 if(folder!=='scans'&&folder!=='staffs')return res.status(404).json({error:'Media file not found'});
 let allowed=folder==='staffs'
  ?req.actor!.permissions.includes('*')||req.actor!.permissions.includes('staff:read')
  :req.actor!.permissions.includes('*')||req.actor!.permissions.includes('patients:read')||req.actor!.permissions.includes('investigations:process')||req.actor!.permissions.includes('investigations:results:manage');
 if(folder==='staffs'&&!allowed){const ownPhoto=await query(`SELECT 1 FROM staff s WHERE s.id=$1 AND COALESCE(NULLIF(s.photo_data_url,''),CASE WHEN s.mongo_source_data->>'photo' ~* '^(img|staff)_[a-z0-9_-]+\\.(jpg|jpeg|png|webp)$' THEN '/api/media/staffs/'||(s.mongo_source_data->>'photo') ELSE NULL END)=$2`,[req.actor!.id,`/api/media/staffs/${String(req.params.filename??'')}`]);allowed=Boolean(ownPhoto.rows[0])}
 if(!allowed)return res.status(403).json({error:'Permission denied'});
 const filePath=storedMediaPath(folder,String(req.params.filename??''));
 if(!filePath)return res.status(404).json({error:'Media file not found'});
 return res.sendFile(filePath,{headers:{'Cache-Control':'private, max-age=3600'}},error=>{
  const status=(error as (Error&{statusCode?:number})|undefined)?.statusCode;
  if(error&&!res.headersSent)res.status(status===404?404:500).json({error:status===404?'Media file not found':'Could not read media file'});
 });
});
const loginLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
const passkeySchema = z.string().trim().min(4, 'Passkeys must be at least 4 characters').regex(/^[A-Za-z0-9_-]+$/, 'Use only letters, numbers, underscores, or hyphens');
const loginSchema = z.object({ passkey: passkeySchema });
const changeOwnPasskeySchema = z.object({passkey:passkeySchema,confirmPasskey:passkeySchema}).refine(value=>value.passkey===value.confirmPasskey,{path:['confirmPasskey'],message:'The passkeys do not match'});
const createStaffSchema = z.object({
  fullName: z.string().trim().min(1).max(160),
  passkey: passkeySchema,
  roleId: z.string().uuid().optional().or(z.literal('')),
  department: z.string().trim().max(120).optional().default(''),
  dateOfBirth: z.string().date().optional().or(z.literal('')),
  phoneNumber: z.string().trim().max(40).optional().default(''),
  email: z.string().trim().max(254).email().or(z.literal('')).optional().default(''),
  stateOfOrigin: z.string().trim().max(120).optional().default(''),
  lga: z.string().trim().max(120).optional().default(''),
  nationality: z.string().trim().max(120).optional().default(''),
  qualification: z.string().trim().max(300).optional().default(''),
  nextOfKinName: z.string().trim().max(160).optional().default(''),
  nextOfKinPhone: z.string().trim().max(40).optional().default(''),
  homeAddress: z.string().trim().max(2000).optional().default(''),
  refereeGuarantor: z.string().trim().max(300).optional().default(''),
  photoDataUrl: z.string().max(700_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/).optional().default(''),
});
const roleSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(''),
  permissionCodes: z.array(z.string()).default([]),
});
const permissionSchema = z.object({ permissionCodes: z.array(z.string()) });
const staffUpdateSchema = z.object({ fullName: z.string().trim().min(1).max(160).optional(), active: z.boolean().optional(), department:z.string().max(120).optional(), dateOfBirth:z.string().max(40).optional(), phoneNumber:z.string().max(40).optional(), email:z.string().email().max(240).or(z.literal('')).optional(), stateOfOrigin:z.string().max(120).optional(), lga:z.string().max(120).optional(), nationality:z.string().max(120).optional(), qualification:z.string().max(240).optional(), nextOfKinName:z.string().max(160).optional(), nextOfKinPhone:z.string().max(40).optional(), jobTitle:z.string().max(160).optional(), homeAddress:z.string().max(2000).optional(), refereeGuarantor:z.string().max(240).optional(), photoDataUrl:z.string().max(700000).optional() });
const idSchema = z.string().uuid();
const additionalDrugUnitSchema = z.object({
  name: z.string().trim().min(1).max(32),
  factorToBase: z.coerce.number().positive().max(1_000_000_000),
});
const drugSchema = z.object({
  name: z.string().trim().min(1).max(160),
  genericName: z.string().trim().max(160).default(''),
  strength: z.string().trim().max(80).default(''),
  dosageForm: z.string().trim().min(1).max(80),
  baseUnit: z.string().trim().min(1).max(32),
  additionalUnits: z.array(additionalDrugUnitSchema).max(12).default([]),
  receivedUnit: z.string().trim().min(1).max(32),
  manufacturer: z.string().trim().max(160).default(''),
  lowStockThreshold: z.coerce.number().min(0).max(1_000_000_000).default(0),
  expiryWarningDays: z.coerce.number().int().min(1).max(3650).default(90),
  purchaseUnitCost: z.coerce.number().min(0).max(1_000_000_000_000),
  saleUnitPrice: z.coerce.number().min(0).max(1_000_000_000_000),
  batchNumber: z.string().trim().min(1).max(100),
  batchQuantity: z.coerce.number().positive().max(1_000_000_000),
  expiryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter an expiry date'),
});
const drugEditSchema = z.object({
  batchId: z.string().uuid(),
  name: z.string().trim().min(1).max(160),
  genericName: z.string().trim().max(160),
  strength: z.string().trim().max(80),
  dosageForm: z.string().trim().min(1).max(80),
  manufacturer: z.string().trim().max(160),
  lowStockThreshold: z.coerce.number().nonnegative().max(1_000_000_000),
  expiryWarningDays: z.coerce.number().int().min(1).max(3650),
  batchNumber: z.string().trim().min(1).max(100),
  receivedQuantity: z.coerce.number().nonnegative().max(1_000_000_000),
  receivedUnit: z.string().trim().min(1).max(32),
  remainingQuantity: z.coerce.number().nonnegative().max(1_000_000_000),
  expiryDate: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}$/), z.null()]),
  purchaseCostPerReceivedUnit: z.coerce.number().nonnegative().max(1_000_000_000_000),
  salePricePerReceivedUnit: z.coerce.number().nonnegative().max(1_000_000_000_000),
});
const consumableSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300).default(''),
  baseUnit: z.string().trim().min(1).max(32),
  additionalUnits: z.array(additionalDrugUnitSchema).max(12).default([]),
  receivedUnit: z.string().trim().min(1).max(32),
  batchNumber: z.string().trim().min(1).max(100),
  batchQuantity: z.coerce.number().positive().max(1_000_000_000),
  lowStockThreshold: z.coerce.number().min(0).max(1_000_000_000).default(0),
});
const consumableEditSchema = z.object({
  batchId: z.string().uuid().nullable(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(300),
  lowStockThreshold: z.coerce.number().nonnegative().max(1_000_000_000),
  batchNumber: z.string().trim().min(1).max(100).nullable(),
  receivedQuantity: z.coerce.number().nonnegative().max(1_000_000_000),
  receivedUnit: z.string().trim().min(1).max(32),
  remainingQuantity: z.coerce.number().nonnegative().max(1_000_000_000),
  totalOnHand: z.coerce.number().nonnegative().max(1_000_000_000),
});
const batchMovementSchema = z.object({
  batchId: z.string().uuid(),
  unitName: z.string().trim().min(1).max(32),
  quantity: z.coerce.number().positive().max(1_000_000_000),
  notes: z.string().trim().max(500).default(''),
});
const drugPrescriptionSchema = z.object({
  patientId: z.string().uuid(),
  quantity: z.coerce.number().positive().max(1_000_000_000),
  unitName: z.string().trim().min(1).max(32),
  dose: z.string().trim().max(120).default(''),
  frequency: z.string().trim().max(120).default(''),
  duration: z.string().trim().max(80).default(''),
  notes: z.string().trim().max(500).default(''),
});
const prescriptionCartSchema=z.object({instruction:z.string().trim().max(5000).default(''),patientStatus:z.enum(['inpatient','outpatient','emergency']),items:z.array(z.object({drugId:z.string().uuid(),intervalHours:z.coerce.number().int().refine(value=>[4,6,8,12,24,48].includes(value)),durationDays:z.coerce.number().positive().max(365),doseAmount:z.coerce.number().positive().max(1_000_000),doseUnit:z.string().trim().min(1).max(32)})).min(1).max(30)});
const drugSaleSchema = batchMovementSchema.extend({
  prescriptionId: z.string().uuid().nullable().optional(),
  patientName: z.string().trim().max(180).default(''),
});
const financeEntrySchema = z.object({ entryType:z.enum(['utility_bill','service_fee']),category:z.string().trim().min(2).max(80),description:z.string().trim().max(300).default(''),amount:z.coerce.number().nonnegative().max(1_000_000_000_000),status:z.enum(['recorded','paid','waived']).default('recorded'),referenceNumber:z.string().trim().max(100).default(''),periodStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),periodEnd:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')) });
const staffExpenseSchema = z.object({ category:z.string().trim().min(2).max(80), description:z.string().trim().max(300).default(''), amountNgn:z.coerce.number().positive().max(1_000_000_000_000), expenseDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/), referenceNumber:z.string().trim().max(100).default('') });
const patientSchema=z.object({fullName:z.string().trim().min(1).max(180),patientNumber:z.string().trim().min(2).max(32).optional(),dateOfBirth:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),age:z.preprocess(v=>v===''||v===null||v===undefined?undefined:v,z.coerce.number().min(0).max(130).optional()),ageType:z.enum(['days','weeks','months','years']).optional().or(z.literal('')),sex:z.enum(['Male','Female','']).default(''),phone:z.string().trim().max(40).default(''),address:z.string().trim().max(1000).default(''),religion:z.string().trim().max(80).default(''),nextOfKin:z.string().trim().max(180).default(''),nextOfKinPhone:z.string().trim().max(40).default('')});
const patientEditSchema=patientSchema.extend({patientNumber:z.string().trim().min(2).max(32),patientStatus:z.enum(['inpatient','emergency','outpatient']),familyMemberCount:z.coerce.number().int().min(0).max(100),discountAmountNgn:z.coerce.number().nonnegative().max(1_000_000_000),consultationBillServiceId:z.string().uuid().optional().or(z.literal('')),procedureFeeNgn:z.coerce.number().nonnegative().max(1_000_000_000),mongoData:z.record(z.unknown()).optional()});
const patientBillingSchema=z.object({discountAmountNgn:z.coerce.number().nonnegative().max(1_000_000_000).optional(),procedureFeeNgn:z.coerce.number().nonnegative().max(1_000_000_000).optional()}).refine(b=>b.discountAmountNgn!==undefined||b.procedureFeeNgn!==undefined);
const patientMedicationRecordSchema=z.object({time_stamp:z.string().max(200).default(''),medication:z.string().max(3000).default(''),dosage:z.string().max(1000).default(''),route:z.string().max(500).default(''),oxygen:z.string().max(500).default(''),remark:z.string().max(5000).default('')});
const patientUrineRecordSchema=z.object({recorded_at_text:z.string().max(200).default(''),input:z.string().max(1000).default(''),output:z.string().max(1000).default(''),sign:z.string().max(1000).default(''),remark:z.string().max(5000).default('')});
const patientChartEntrySchema=z.object({section:z.enum(['vitals','lab_results','prescription','medication_chart','urine_chart','utilities_consumables']),title:z.string().trim().min(1).max(180),details:z.string().trim().max(5000).default('')});
const patientInvestigationRequestSchema=z.object({catalogItemIds:z.array(z.string().uuid()).min(1).max(20).optional(),catalogItemId:z.string().uuid().optional(),clinicalNotes:z.string().trim().max(5000).default(''),requestKey:z.string().uuid().optional()}).refine(value=>(value.catalogItemIds?.length??0)>0||Boolean(value.catalogItemId),{path:['catalogItemIds'],message:'Choose at least one test or scan'});
const investigationPaymentSchema=z.object({paymentMethod:z.string().trim().min(2).max(40),reference:z.string().trim().max(120).default('')});
const investigationTemplateSchema=z.object({name:z.string().trim().min(2).max(160),itemType:z.enum(['test','scan']),fields:z.array(z.record(z.unknown())).max(100).default([]),reportHtml:z.string().max(30000).default('')});
const investigationResultSchema=z.object({source:z.enum(['local','mongodb']).default('local'),resultText:z.string().max(30000).default(''),resultFields:z.record(z.unknown()).default({}),attachments:z.array(z.object({name:z.string().trim().min(1).max(180),mimeType:z.enum(['image/jpeg','image/png','image/webp','application/pdf']),dataUrl:z.string().max(12_000_000).refine(value=>value.startsWith('data:')||isStoredMediaUrl(value,'scans'),'Invalid media reference')})).max(6).default([])});
const investigationSourceSchema=z.enum(['local','mongodb']);
function investigationId(source:string,value:unknown){return source==='local'?idSchema.safeParse(value):z.string().regex(/^[a-f0-9]{24}$/i).safeParse(value)}
function sanitizeResultHtml(value:string){
 const allowed=new Set(['div','p','br','strong','b','em','i','u','h1','h2','h3','table','thead','tbody','tr','td','th','span','img']);let output='';let cursor=0;
 const escapeText=(text:string)=>text.replace(/&(?!#?(?:\w+);)/g,'&amp;').replace(/</g,'&lt;');
 const sizePx=(size:string)=>({1:'10px',2:'13px',3:'16px',4:'18px',5:'24px',6:'32px',7:'48px'} as Record<string,string>)[size]??'';
 for(const match of value.matchAll(/<\/?([a-z][a-z0-9]*)\b([^>]*)>/gi)){const raw=match[0];const tag=(match[1]??'').toLowerCase();const attrs=match[2]??'';const index=match.index??cursor;output+=escapeText(value.slice(cursor,index));cursor=index+raw.length;
  if(tag==='font'){if(raw.startsWith('</'))output+='</span>';else{const color=(/\bcolor\s*=\s*["']?([^\s"'>]+)/i.exec(attrs)?.[1]??'').toLowerCase();const size=sizePx(/\bsize\s*=\s*["']?(\d)/i.exec(attrs)?.[1]??'');const safeColor=/^(#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|red|blue|green|black|white|purple|orange|navy|teal)$/i.test(color)?color:'';const styles=[safeColor?`color:${safeColor}`:'',size?`font-size:${size}`:''].filter(Boolean).join(';');output+=`<span${styles?` style="${styles}"`:''}>`;}continue}
  if(!allowed.has(tag))continue;if(raw.startsWith('</')){output+=`</${tag}>`;continue}let safeAttrs='';if(tag==='img'){const src=/\bsrc\s*=\s*["'](data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+)["']/i.exec(attrs)?.[1];if(src)safeAttrs=` src="${src}" alt=""`;else continue}else if(tag==='span'){const color=(/\bcolor\s*:\s*([^;"']+)/i.exec(attrs)?.[1]??'').trim().toLowerCase();const fontSize=(/\bfont-size\s*:\s*(\d{1,2}px)/i.exec(attrs)?.[1]??'').toLowerCase();const safeColor=/^(#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|red|blue|green|black|white|purple|orange|navy|teal)$/i.test(color)?color:'';const safeSize=/^(?:[8-9]|[1-6]\d|7[0-2])px$/.test(fontSize)?fontSize:'';const styles=[safeColor?`color:${safeColor}`:'',safeSize?`font-size:${safeSize}`:''].filter(Boolean).join(';');if(styles)safeAttrs=` style="${styles}"`}
  if(tag==='td'||tag==='th')for(const attr of ['colspan','rowspan']){const valueMatch=new RegExp(`\\b${attr}\\s*=\\s*["']?(\\d{1,2})`,'i').exec(attrs);if(valueMatch){const n=Math.max(1,Math.min(20,Number(valueMatch[1])));safeAttrs+=` ${attr}="${n}"`}}
  output+=`<${tag}${safeAttrs}>`;
 }
 return output+escapeText(value.slice(cursor));
}
const patientClinicalNoteSchema=z.object({diagnosis:z.string().trim().max(500).default(''),note:z.string().trim().min(1).max(20000)});
const patientClinicalNoteDraftSchema=z.object({diagnosis:z.string().trim().max(500).default(''),note:z.string().max(20000).default('')});
const nullableVitalNumber=z.preprocess(value=>value===''||value===null||value===undefined?null:value,z.coerce.number().min(-999_999_999).max(999_999_999).nullable());
const patientVitalEditSchema=z.object({date:z.string().trim().max(200).default(''),bloodPressure:z.string().trim().max(120).default(''),pulse:nullableVitalNumber,temperature:nullableVitalNumber,height:nullableVitalNumber,weight:nullableVitalNumber,bmi:nullableVitalNumber,spo:nullableVitalNumber,oxygen:nullableVitalNumber,respiratory:nullableVitalNumber,rbs:nullableVitalNumber});
const patientDiagnosisSchema=z.object({name:z.string().trim().min(1).max(180),type:z.enum(['HISTORY','TEST'])});
const familyPatientSchema=patientSchema.extend({familyMemberCount:z.coerce.number().int().min(1).max(100)});
const antenatalPatientSchema=patientSchema.extend({subscribe:z.string().trim().max(80).default(''),center:z.string().trim().max(180).default(''),specialPoints:z.string().trim().max(500).default(''),sect:z.string().trim().max(120).default(''),tribe:z.string().trim().max(120).default(''),spousePhone:z.string().trim().max(40).default(''),nextOfKinAddress:z.string().trim().max(1000).default(''),dateOfBooking:z.string().trim().max(40).default(''),occupation:z.string().trim().max(180).default(''),educationLevel:z.string().trim().max(180).default(''),maritalStatus:z.string().trim().max(80).default(''),ageAtMarriage:z.string().trim().max(40).default(''),LMP:z.string().trim().max(40).default(''),eddByUss:z.string().trim().max(40).default(''),eddDate:z.string().trim().max(40).default(''),averageMonthlyFamilyIncome:z.string().trim().max(80).default(''),PreviousePregnancies:z.string().trim().max(40).default(''),NoOfLivingChildren:z.string().trim().max(40).default(''),NumberOfOperations:z.string().trim().max(40).default('')});
const antenatalEditableProfileSchema=z.object({fullName:z.string().trim().min(1).max(180),dateOfBirth:z.string().trim().max(40),age:z.preprocess(v=>v===''||v===undefined?undefined:Number(v),z.number().min(0).max(130).optional()),ageType:z.string().trim().max(20),sex:z.string().trim().max(20),address:z.string().trim().max(1000),religion:z.string().trim().max(80),phone:z.string().trim().max(40),nextOfKin:z.string().trim().max(180),nextOfKinPhone:z.string().trim().max(40),subscription:z.string().trim().max(80),center:z.string().trim().max(180),special_points:z.string().trim().max(500),sect:z.string().trim().max(120),tribe:z.string().trim().max(120),spouse_phone:z.string().trim().max(40),next_of_kin_address:z.string().trim().max(1000),date_of_booking:z.string().trim().max(40),occupation:z.string().trim().max(180),education_level:z.string().trim().max(180),marital_status:z.string().trim().max(80),age_at_marriage:z.string().trim().max(40),lmp:z.string().trim().max(40),edd_by_uss:z.string().trim().max(40),edd_date:z.string().trim().max(40),average_monthly_family_income:z.string().trim().max(80),heart_disease:z.string().trim().max(500),kidney_disease:z.string().trim().max(500),diabetes:z.string().trim().max(500),chest_disease:z.string().trim().max(500),covid:z.string().trim().max(500),previous_pregnancies:z.string().trim().max(80),no_of_living_children:z.string().trim().max(80),number_of_operations:z.string().trim().max(80)});
const antenatalOperationSchema=z.object({event_type:z.string().trim().max(300).default(''),date_of_birth:z.string().trim().max(40).default(''),duration_of_pregnancy:z.string().trim().max(120).default(''),birth_weight:z.string().trim().max(80).default(''),complication_in_pregnancy:z.string().trim().max(1000).default(''),complication_in_labour:z.string().trim().max(1000).default(''),puer_premium:z.string().trim().max(1000).default(''),age_at_death:z.string().trim().max(80).default(''),cause_of_death:z.string().trim().max(1000).default('')});
const antenatalRecordSchema=z.object({date:z.string().trim().max(40).default(''),height_of_fundus:z.string().trim().max(200).default(''),presenting_part_to_brim:z.string().trim().max(300).default(''),presentation_and_position:z.string().trim().max(300).default(''),oedema:z.string().trim().max(500).default(''),foetal_heart:z.string().trim().max(200).default(''),urine:z.string().trim().max(500).default(''),bp:z.string().trim().max(120).default(''),weight:z.string().trim().max(120).default(''),hb:z.string().trim().max(120).default(''),remark:z.string().trim().max(2000).default(''),initial_of_examiner:z.string().trim().max(120).default(''),return_note:z.string().trim().max(500).default('')});
const antenatalPhysicalRowSchema=z.object({general_condition:z.string().max(3000).default(''),oedema:z.string().max(2000).default(''),anaemia:z.string().max(2000).default(''),respiratory_system:z.string().max(3000).default(''),cardiovascular_system:z.string().max(3000).default(''),abdomen:z.string().max(3000).default(''),spleen:z.string().max(2000).default(''),liver:z.string().max(2000).default(''),preliminary:z.string().max(3000).default(''),height:z.string().max(80).default(''),weight:z.string().max(80).default(''),feet:z.string().max(40).default(''),inches:z.string().max(40).default(''),st:z.string().max(40).default(''),lbs:z.string().max(40).default(''),bp:z.string().max(80).default(''),albumin:z.string().max(200).default(''),sugar:z.string().max(200).default('')});
const antenatalAssessmentSchema=z.object({letter:z.string().trim().max(5000).default(''),special_investigation:z.string().trim().max(5000).default(''),urinary_symptoms:z.string().trim().max(2000).default(''),history_preg:z.string().trim().max(5000).default(''),vomiting:z.string().trim().max(2000).default(''),vaginal_discharge:z.string().trim().max(2000).default(''),swelling_of_ankles:z.string().trim().max(2000).default(''),bleeding:z.string().trim().max(2000).default(''),other_symptoms:z.string().trim().max(5000).default(''),general_condition:z.string().trim().max(2000).default(''),oedema:z.string().trim().max(2000).default(''),anaemia:z.string().trim().max(2000).default(''),respiratory_system:z.string().trim().max(3000).default(''),cardiovascular_system:z.string().trim().max(3000).default(''),abdomen:z.string().trim().max(3000).default(''),spleen:z.string().trim().max(2000).default(''),liver:z.string().trim().max(2000).default(''),preliminary:z.string().trim().max(3000).default(''),height:z.string().trim().max(80).default(''),weight:z.string().trim().max(80).default(''),feet:z.string().trim().max(40).default(''),inches:z.string().trim().max(40).default(''),st:z.string().trim().max(40).default(''),lbs:z.string().trim().max(40).default(''),bp:z.string().trim().max(80).default(''),albumin:z.string().trim().max(200).default(''),sugar:z.string().trim().max(200).default(''),breast_nipples:z.string().trim().max(2000).default(''),hb:z.string().trim().max(120).default(''),rh:z.string().trim().max(120).default(''),genotype:z.string().trim().max(120).default(''),uss:z.string().trim().max(1000).default(''),blood_group:z.string().trim().max(80).default(''),chest_xray:z.string().trim().max(1000).default(''),examiner:z.string().trim().max(180).default(''),comments:z.string().trim().max(5000).default(''),pelvic_assessment:z.string().trim().max(3000).default(''),special_instruction:z.string().trim().max(5000).default(''),physical_exam_rows:z.array(antenatalPhysicalRowSchema).max(200).default([])});
const optionalNumeric=z.preprocess(value=>value===''||value===null||value===undefined?null:Number(value),z.number().finite().nullable());
const antenatalLabourSchema=z.object({date:z.string().trim().max(40).default(''),bp:z.string().trim().max(120).default(''),rr:optionalNumeric,temperature:optionalNumeric,contraction:optionalNumeric,intensity:optionalNumeric,fhr:optionalNumeric,pr:optionalNumeric,ve:optionalNumeric,staff_id:z.string().trim().max(120).default('')});
const antenatalBabySchema=z.object({date:z.string().trim().max(40).default(''),pulse:optionalNumeric,respiratory:optionalNumeric,temperature:optionalNumeric,height:optionalNumeric,weight:optionalNumeric,bmi:optionalNumeric,spo:optionalNumeric,oxygen:optionalNumeric,rbs:optionalNumeric,hc:optionalNumeric,staff_id:z.string().trim().max(120).default('')});
const familyMemberSchema=patientSchema;
const patientCardBillingSchema=z.object({morningStart:z.string().regex(/^\d{2}:\d{2}$/),eveningStart:z.string().regex(/^\d{2}:\d{2}$/),morningAmountNgn:z.coerce.number().nonnegative().max(1_000_000_000),eveningAmountNgn:z.coerce.number().nonnegative().max(1_000_000_000),familyMorningAmountNgn:z.preprocess(v=>v===''||v===null||v===undefined?null:Number(v),z.number().nonnegative().max(1_000_000_000).nullable()),familyEveningAmountNgn:z.preprocess(v=>v===''||v===null||v===undefined?null:Number(v),z.number().nonnegative().max(1_000_000_000).nullable())});
const diagnosisSchema=z.object({name:z.string().trim().min(2).max(180),description:z.string().trim().max(500).default('')});
const clinicalCatalogSchema=z.object({itemType:z.enum(['service','test','scan']),name:z.string().trim().min(2).max(180),description:z.string().trim().max(500).default(''),priceNgn:z.coerce.number().nonnegative().max(1_000_000_000)});
const antenatalPackagePricesSchema=z.object({basic:z.coerce.number().nonnegative().max(1_000_000_000),silver:z.coerce.number().nonnegative().max(1_000_000_000),gold:z.coerce.number().nonnegative().max(1_000_000_000)});
const serviceSchema=z.object({name:z.string().trim().min(2).max(120),billingUnit:z.enum(['hour','day','use','flat']),rateNgn:z.coerce.number().nonnegative().max(1_000_000_000)});
const defaultThemeColors={pageBackground:'#f5f8f7',pageText:'#18333a',containerBackground:'#ffffff',containerText:'#254348',mutedText:'#718588',border:'#e1eae6',inputBackground:'#ffffff',inputText:'#254542',inputBorder:'#dfe8e5',success:'#318362',warning:'#a77b3e',danger:'#b74d46',info:'#4773a8'};
const themeColorSchema=z.object({pageBackground:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),pageText:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),containerBackground:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),containerText:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),mutedText:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),border:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),inputBackground:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),inputText:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),inputBorder:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),success:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),warning:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),danger:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),info:z.string().regex(/^#[0-9a-fA-F]{6}$/).optional()});
const appSettingsSchema=z.object({appName:z.string().trim().min(1).max(80),primaryColor:z.string().regex(/^#[0-9a-fA-F]{6}$/),sidebarColor:z.string().regex(/^#[0-9a-fA-F]{6}$/),themeColors:themeColorSchema.optional(),logoDataUrl:z.string().max(700_000).regex(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/).nullable()});
const chargeSchema=z.object({patientId:z.string().uuid(),serviceId:z.string().uuid(),quantity:z.coerce.number().positive().max(100000),serviceStart:z.string().datetime().optional(),serviceEnd:z.string().datetime().optional(),notes:z.string().trim().max(500).default('')});
const utilityItemSchema=z.object({name:z.string().trim().min(1).max(120),baseUnit:z.string().trim().min(1).max(32),initialQuantity:z.coerce.number().nonnegative().max(1e12).default(0),lowStockLimit:z.coerce.number().nonnegative().max(1e12).default(0),purchaseCostPerUnit:z.number().nonnegative().nullable().optional()});
const utilityMovementSchema=z.object({utilityId:z.string().uuid(),movementType:z.enum(['received','used']),quantity:z.coerce.number().positive().max(1e12),notes:z.string().trim().max(500).default('')});

const projectRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
let mongoMigrationActive=false;
type MigrationStepResult={name:string;status:'completed'|'partial'|'failed';exitCode:number|null;output:string;error:string;warning?:string;attempts:number};
function migrationIntegrityWarnings(name:string,output:string,errorOutput:string):string[]{
 let summary:Record<string,unknown>;
 try{summary=JSON.parse(output) as Record<string,unknown>}catch{
  const exported=Number(errorOutput.match(/exported\s+(\d+)\s+records/i)?.[1]);
  if(name==='patients'&&Number.isFinite(exported)){const imported=Number(output.match(/Imported\s+(\d+)\s+ofm\.patients/i)?.[1]);return imported===exported?[]:[`MongoDB exported ${exported} patient documents but the importer reports ${Number.isFinite(imported)?imported:0}.`]}
  if(name==='staff'&&Number.isFinite(exported)){const match=output.match(/Imported\s+(\d+)\s+new\s+and\s+refreshed\s+(\d+)/i);const processed=match?Number(match[1])+Number(match[2]):NaN;return processed===exported?[]:[`MongoDB exported ${exported} staff documents but the importer reports ${Number.isFinite(processed)?processed:0}.`]}
  return[]
 }
 const num=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:0;
 const warnings:string[]=[];
 const field=(key:string)=>num(summary[key]);
 if(name==='inventory'){
  const imported=summary.imported as Record<string,unknown>|undefined;const mapped=num(imported?.drug)+num(imported?.consumable)+num(imported?.utility)+num(imported?.alreadyImported);const skipped=num(imported?.skipped);
  if(mapped+skipped!==field('sourceRecords')||field('rawSourceDocumentsArchived')!==field('sourceRecords'))warnings.push(`Inventory reconciliation: ${field('rawSourceDocumentsArchived')} of ${field('sourceRecords')} raw source documents were archived; ${skipped} source records are not normalized into inventory.`);
 }
 if(name==='catalogs'){
  const skippedDiagnosis=field('skippedDiagnosis'),skippedClinical=field('skippedClinical');
  if(field('diagnosisDocumentsArchived')!==field('diagnosisSource')||field('serviceDocumentsArchived')!==field('serviceSource'))warnings.push(`Catalog reconciliation: diagnosis archives ${field('diagnosisDocumentsArchived')}/${field('diagnosisSource')}; service archives ${field('serviceDocumentsArchived')}/${field('serviceSource')}.`);
 }
 if(name==='clinical-notes'){
  const source=field('sourceNotes'),saved=field('importedNotes')+field('updatedNotes'),skipped=field('skippedNotesWithoutUid');
  if(source!==saved+skipped||skipped>0)warnings.push(`Clinical note reconciliation: ${saved} of ${source} source notes were stored; ${skipped} were skipped because their source document has no patient ID.`);
  if(field('missingPatientUid')||field('unmatchedPatients')||field('unmatchedDoctors'))warnings.push(`${field('missingPatientUid')} source documents had no patient ID; ${field('unmatchedPatients')} note rows have no matching patient; ${field('unmatchedDoctors')} note rows have no matching staff account.`);
 }
 if(name==='patient-vitals'&&field('sourceEntries')!==field('imported')+field('updated')+field('skippedRowsMissingUid'))warnings.push(`Vital record reconciliation: ${field('imported')+field('updated')} of ${field('sourceEntries')} source rows were stored; ${field('skippedRowsMissingUid')} were skipped for missing patient IDs.`);
 if(name==='patient-vitals'&&(field('missingUid')||field('unmatchedPatients')||field('unmatchedStaff')||field('invalidNumericValues')))warnings.push(`${field('missingUid')} source documents had no patient ID; ${field('unmatchedPatients')} vital rows have no matching patient; ${field('unmatchedStaff')} have no matching staff account; ${field('invalidNumericValues')} numeric values could not be normalized (original JSON is retained).`);
 if(name==='patient-diagnoses'&&(field('unmatchedPatients')||field('unmatchedStaff')))warnings.push(`${field('unmatchedPatients')} diagnoses have no matching patient and ${field('unmatchedStaff')} have no matching staff account.`);
 if(name==='patient-diagnoses'&&(field('catalogDocuments')!==field('catalogSourceRecords')||field('patientDiagnosisDocuments')!==field('patientAdded')+field('patientUpdated')))warnings.push('Diagnosis reconciliation: MongoDB source document counts do not match PostgreSQL source records.');
 if(name==='patient-medications'&&field('sourceEntries')!==field('imported')+field('updated')+field('skippedRowsMissingUid'))warnings.push(`Medication reconciliation: ${field('imported')+field('updated')} of ${field('sourceEntries')} source rows were stored; ${field('skippedRowsMissingUid')} were skipped for missing patient IDs.`);
 if(name==='patient-medications'&&(field('missingUid')||field('unmatchedPatients')||field('unmatchedStaff')))warnings.push(`${field('missingUid')} source documents had no patient ID; ${field('unmatchedPatients')} medication rows have no matching patient; ${field('unmatchedStaff')} have no matching staff account.`);
 if(name==='patient-prescriptions'&&(field('missingUid')||field('invalidParentIds')||field('unmatchedPatients')||field('unmatchedDoctors')||field('postgresUnlinkedRecords')))warnings.push(`${field('unmatchedPatients')} prescription records have no matching patient; ${field('unmatchedDoctors')} have no matching doctor; ${field('postgresUnlinkedRecords')} PostgreSQL records remain unlinked.`);
 if(name==='patient-prescriptions'&&(field('sourceDocuments')!==field('insertedRecords')+field('refreshedRecords')||field('sourceItems')!==field('insertedItems')+field('refreshedItems')||field('sourceDocuments')!==field('postgresRecords')||field('sourceItems')!==field('postgresItems')))warnings.push('Prescription reconciliation: source document or prescription-line totals do not match PostgreSQL totals.');
 if(name==='patient-urine'&&(field('missingUid')||field('unmatchedPatients')))warnings.push(`${field('missingUid')} source documents had no patient ID; ${field('unmatchedPatients')} urine rows have no matching patient.`);
 if(name==='patient-urine'&&field('sourceEntries')!==field('imported')+field('updated')+field('skippedRowsMissingUid'))warnings.push(`Urine chart reconciliation: ${field('imported')+field('updated')} of ${field('sourceEntries')} source rows were stored; ${field('skippedRowsMissingUid')} were skipped for missing patient IDs.`);
 if(name==='patient-requests'&&field('documents')!==field('imported')+field('updated'))warnings.push(`Request reconciliation: ${field('imported')+field('updated')} of ${field('documents')} source requests were stored.`);
 if(name==='antenatal-records'){
  const checks:[string,number,number][]=[['profiles',field('sourceProfiles'),field('profilesImported')],['operations',field('sourceOperations'),field('operationsImported')],['antenatal records',field('sourceRecords'),field('antenatalRecordsImported')],['assessments',field('sourceAssessments'),field('assessmentsImported')],['labour rows',field('sourceLabourRows'),field('labourRecordsImported')],['baby vital rows',field('sourceBabyRows'),field('babyVitalsImported')]];
  const mismatches=checks.filter(([,source,saved])=>source!==saved).map(([label,source,saved])=>`${label}: ${saved}/${source}`).join('; ');
  if(mismatches||field('unmatchedPatients')||field('unmatchedAssessments')||field('unmatchedLabour')||field('unmatchedBaby'))warnings.push(`Antenatal source/target reconciliation: ${mismatches||'counts matched'}; ${field('unmatchedPatients')} patient profiles, ${field('unmatchedAssessments')} assessments, ${field('unmatchedLabour')} labour documents, and ${field('unmatchedBaby')} baby documents lack patient links.`);
 }
 if(name==='patient-lab-scan'&&(field('failedRecords')||field('unmatchedLabPatients')||field('unmatchedScanPatients')||field('unmatchedLabResultRows')||field('unmatchedScanResultRows')||field('missingUidDocuments')||field('sourceContentMismatchRows')||field('individualLabResultsFound')+field('individualScanResultsFound')!==field('allRecordsInserted')+field('allRecordsRefreshed')))warnings.push(`${field('unmatchedLabResultRows')} lab rows and ${field('unmatchedScanResultRows')} scan rows have no patient match; source/target row counts or report content need reconciliation.`);
 if(name==='patient-requests'&&(field('missingUid')||field('unmatchedPatients')||field('unmatchedStaff')))warnings.push(`${field('missingUid')} source requests had no patient ID; ${field('unmatchedPatients')} requests have no matching patient; ${field('unmatchedStaff')} have no matching staff account.`);
 if(name==='billing-and-expenses'){
  const source=summary.source as Record<string,unknown>|undefined,processed=summary.processed as Record<string,unknown>|undefined;
  for(const key of ['bills','items','auditEvents','expenses'])if(num(source?.[key])!==num(processed?.[key]))warnings.push(`${key}: ${num(processed?.[key])} of ${num(source?.[key])} source records were processed.`);
 }
 return warnings;
}
function migrationCountMismatch(name:string,output:string):boolean{
 let summary:Record<string,unknown>;try{summary=JSON.parse(output) as Record<string,unknown>}catch{return false}
 const n=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:0;const f=(key:string)=>n(summary[key]);
 if(name==='inventory'){const imported=summary.imported as Record<string,unknown>|undefined;return n(imported?.drug)+n(imported?.consumable)+n(imported?.utility)+n(imported?.skipped)+n(imported?.alreadyImported)!==f('sourceRecords')||f('rawSourceDocumentsArchived')!==f('sourceRecords')}
 if(name==='catalogs')return f('diagnosisDocumentsArchived')!==f('diagnosisSource')||f('serviceDocumentsArchived')!==f('serviceSource');
 if(name==='clinical-notes')return f('sourceNotes')!==f('importedNotes')+f('updatedNotes')+f('skippedNotesWithoutUid');
 if(name==='patient-vitals'||name==='patient-medications'||name==='patient-urine')return f('sourceEntries')!==f('imported')+f('updated')+f('skippedRowsMissingUid');
 if(name==='patient-diagnoses')return f('catalogDocuments')!==f('catalogSourceRecords')||f('patientDiagnosisDocuments')!==f('patientAdded')+f('patientUpdated');
 if(name==='patient-prescriptions')return f('sourceDocuments')!==f('insertedRecords')+f('refreshedRecords')||f('sourceItems')!==f('insertedItems')+f('refreshedItems')||f('sourceDocuments')!==f('postgresRecords')||f('sourceItems')!==f('postgresItems');
 if(name==='antenatal-records')return f('sourceProfiles')!==f('profilesImported')||f('sourceOperations')!==f('operationsImported')||f('sourceRecords')!==f('antenatalRecordsImported')||f('sourceAssessments')!==f('assessmentsImported')||f('sourceLabourRows')!==f('labourRecordsImported')||f('sourceBabyRows')!==f('babyVitalsImported');
 if(name==='patient-lab-scan')return f('individualLabResultsFound')+f('individualScanResultsFound')!==f('allRecordsInserted')+f('allRecordsRefreshed')||f('sourceContentMismatchRows')>0||f('failedRecords')>0;
 if(name==='patient-requests')return f('documents')!==f('imported')+f('updated');
 if(name==='billing-and-expenses'){const source=summary.source as Record<string,unknown>|undefined,processed=summary.processed as Record<string,unknown>|undefined;return ['bills','items','auditEvents','expenses'].some(key=>n(source?.[key])!==n(processed?.[key]))}
 return false;
}
function runImportAttempt(name:string,mongoUri?:string):Promise<MigrationStepResult>{
 const scripts:Record<string,string>={'schema':'scripts/migrate.ts','patients':'scripts/import-mongo-patients.ts','staff':'scripts/import-mongo-staff.ts','inventory':'scripts/import-ofm-utils.ts','catalogs':'scripts/import-ofm-catalogs.ts','clinical-notes':'scripts/import-mongo-clinical-notes.ts','patient-vitals':'scripts/import-mongo-vitals.ts','patient-diagnoses':'scripts/import-mongo-patient-diagnoses.ts','patient-medications':'scripts/import-mongo-patient-medications.ts','patient-prescriptions':'scripts/import-mongo-prescriptions.ts','patient-urine':'scripts/import-mongo-patient-urine.ts','antenatal-records':'scripts/import-mongo-antenatal.ts','patient-lab-scan':'scripts/import-mongo-patient-lab-scan.ts','patient-requests':'scripts/import-mongo-patient-requests.ts','billing-and-expenses':'scripts/import-mongo-billing.ts'};
 const script=scripts[name];if(!script)throw new Error('Unknown MongoDB import step');
 return new Promise((resolve)=>{
  const env={...process.env};
  const bundledMongoExport=path.join(projectRoot,'runtime',process.platform==='win32'?'mongoexport.exe':'mongoexport');
  if(existsSync(bundledMongoExport))env.MONGOEXPORT_PATH=bundledMongoExport;
  if(mongoUri)env.MONGODB_URI=mongoUri;
  const child=spawn(process.execPath,['--import','./scripts/tsx-windows-compat.mjs','--import','tsx',script],{cwd:projectRoot,env,stdio:['ignore','pipe','pipe']});
  let output='';let error='';
  const append=(current:string,chunk:Buffer)=>`${current}${chunk.toString('utf8')}`.slice(-8000);
  child.stdout.on('data',(chunk:Buffer)=>{output=append(output,chunk)});child.stderr.on('data',(chunk:Buffer)=>{error=append(error,chunk)});
  child.once('error',(e)=>resolve({name,status:'failed',exitCode:null,output,error:`Could not start import: ${e.message}`,attempts:1}));
  child.once('exit',(code)=>{const warnings=code===0?migrationIntegrityWarnings(name,output,error):[];resolve({name,status:code!==0?'failed':warnings.length?'partial':'completed',exitCode:code,output,error,warning:warnings.join(' ')||undefined,attempts:1})});
 });
}
async function runImportScript(name:string,mongoUri?:string):Promise<MigrationStepResult>{
 let result:MigrationStepResult|undefined;
 for(let attempt=1;attempt<=3;attempt++){
  result=await runImportAttempt(name,mongoUri);result.attempts=attempt;
  if(result.status==='completed')return result;
  const shouldRetry=result.status==='failed'||migrationCountMismatch(name,result.output);
  if(!shouldRetry)return result;
  if(attempt===3){result.warning=[result.warning,`Source/target reconciliation still failed after ${attempt} attempts; this step is not marked complete.`].filter(Boolean).join(' ');return result}
  await new Promise(resolve=>setTimeout(resolve,750*attempt));
 }
 return result!;
}
async function performMongoMigration(runId:string,actorId:string,mongoUri?:string){
 const steps:MigrationStepResult[]=[];
 try{
   for(const name of ['schema','patients','staff','inventory','catalogs','clinical-notes','patient-vitals','patient-diagnoses','patient-medications','patient-prescriptions','patient-urine','antenatal-records','patient-lab-scan','patient-requests','billing-and-expenses'])steps.push(await runImportScript(name,mongoUri));
  const failed=steps.filter(step=>step.status==='failed').length;const partial=steps.filter(step=>step.status==='partial').length;
  const status=failed===0&&partial===0?'completed':failed===steps.length?'failed':'partial';
  await query('UPDATE data_migration_runs SET status=$2,details=$3::jsonb,finished_at=now(),error=$4 WHERE id=$1',[runId,status,JSON.stringify(steps),failed||partial?`${failed} import step(s) failed; ${partial} step(s) need data reconciliation`:null]);
  await audit(actorId,'migration.mongo_finished','data_migration_run',runId,{status,steps:steps.map(({name,status:stepStatus,exitCode})=>({name,status:stepStatus,exitCode}))});
 }catch(error){
  const message=error instanceof Error?error.message:'MongoDB migration failed';
  await query("UPDATE data_migration_runs SET status='failed',details=$2::jsonb,error=$3,finished_at=now() WHERE id=$1",[runId,JSON.stringify(steps),message]).catch(()=>undefined);
 }finally{mongoMigrationActive=false}
}

function safeUser(actor: NonNullable<Express.Request['actor']>) {
  return {
    id: actor.id,
    fullName: actor.full_name,
    department: actor.department,
    photoDataUrl: actor.photo_data_url,
    active: actor.active,
    roles: actor.roles,
    permissions: actor.permissions,
    mustChangePasskey: actor.must_change_passkey,
  };
}

function validate<T>(schema: z.ZodType<T>, body: unknown, res: import('express').Response): T | undefined {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request', details: parsed.error.flatten() });
    return undefined;
  }
  return parsed.data;
}

async function savePasskeyChange(staffId: string, lookup: string, hash: string, needsRotation: boolean, actorId: string, eventType: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      'UPDATE staff SET passkey_lookup = $1, passkey_hash = $2, must_change_passkey = $3, updated_at = now() WHERE id = $4',
      [lookup, hash, needsRotation, staffId],
    );
    if (result.rowCount !== 1) throw new Error('Staff account not found');
    await client.query(
      'INSERT INTO audit_events (actor_id, event_type, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [actorId, eventType, 'staff', staffId],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

router.post('/auth/login', loginLimiter, async (req, res) => {
  const body = validate(loginSchema, req.body, res);
  if (!body) return;
  const result = await query<{ id: string; full_name: string; passkey_hash: string; passkey_lookup: string; active: boolean }>(
    'SELECT id, full_name, passkey_hash, passkey_lookup, active FROM staff WHERE passkey_lookup = $1',
    [lookupPasskey(body.passkey)],
  );
  const account = result.rows[0];
  const valid = account
    ? await argon2.verify(account.passkey_hash, body.passkey).catch(() => false)
    : await argon2.hash(body.passkey).then(() => false);
  if (!account?.active || !valid) {
    await audit(null, 'auth.login_failed', undefined, undefined, { reason: 'invalid_passkey' });
    return res.status(401).json({ error: 'Invalid passkey' });
  }
  issueSession(res, account.id, account.passkey_lookup);
  await audit(account.id, 'auth.login', 'staff', account.id);
  return res.json({ user: { id: account.id, fullName: account.full_name } });
});

router.post('/auth/logout', authenticate, async (req, res) => {
  res.clearCookie(config.cookieName, { httpOnly: true, signed: true, secure: config.cookieSecure, sameSite: 'strict', path: '/' });
  await audit(req.actor!.id, 'auth.logout', 'staff', req.actor!.id);
  return res.status(204).end();
});

router.get('/auth/me', authenticate, (req, res) => res.json({ user: safeUser(req.actor!) }));

router.post('/auth/rotate-passkey', authenticate, async (req, res) => {
  const passkey = generatePasskey();
  await savePasskeyChange(req.actor!.id, passkey.lookup, await hashPasskey(passkey.value), false, req.actor!.id, 'auth.passkey_rotated');
  issueSession(res, req.actor!.id, passkey.lookup);
  return res.json({ passkey: passkey.value });
});

router.put('/auth/passkey',authenticate,async(req,res)=>{
  const body=validate(changeOwnPasskeySchema,req.body,res);if(!body)return;
  const lookup=lookupPasskey(body.passkey);
  if(lookup===req.actor!.passkey_lookup)return res.status(400).json({error:'Choose a passkey different from your current one'});
  const existing=await query('SELECT id FROM staff WHERE passkey_lookup=$1 AND id<>$2',[lookup,req.actor!.id]);
  if(existing.rowCount)return res.status(409).json({error:'That passkey is already assigned to another staff member'});
  try{
    await savePasskeyChange(req.actor!.id,lookup,await hashPasskey(body.passkey),false,req.actor!.id,'auth.passkey_changed');
  }catch(error){if(typeof error==='object'&&error!==null&&'code'in error&&(error as {code?:unknown}).code==='23505')return res.status(409).json({error:'That passkey is already assigned to another staff member'});throw error}
  issueSession(res,req.actor!.id,lookup);
  return res.json({ok:true});
});

router.get('/admin/permissions', authenticate, requirePermission('roles:manage'), (_req, res) => {
  return res.json(Object.entries(permissionCatalog).map(([code, description]) => ({ code, description })));
});

router.get('/my/expenses', authenticate, requireAnyPermission(['finance:own-expenses:read','finance:own-expenses:manage']), async (req,res) => {
  const period=String(req.query.period??'all');if(!['all','daily','weekly','monthly','yearly'].includes(period))return res.status(400).json({error:'Invalid expense period'});
  const date=String(req.query.date??'').trim();if(date&&!/^\d{4}-\d{2}-\d{2}$/.test(date))return res.status(400).json({error:'Date must be YYYY-MM-DD'});
  const weeksAgo=Math.min(520,Math.max(0,Number(req.query.weeksAgo)||0));const month=Math.min(12,Math.max(1,Number(req.query.month)||new Date().getMonth()+1));const year=Math.min(2200,Math.max(1900,Number(req.query.year)||new Date().getFullYear()));
  const result=await query(`SELECT id,category,description,amount_ngn::text,expense_date,reference_number,created_at,updated_at,(source_legacy_expense_id IS NOT NULL) AS is_imported
    FROM staff_expenses WHERE staff_id=$1 AND deleted_at IS NULL AND CASE
      WHEN $2='all' THEN true
      WHEN $2='daily' THEN expense_date=COALESCE(NULLIF($3,'')::date,current_date)
      WHEN $2='weekly' THEN expense_date>=date_trunc('week',(current_date-($4::int*7))::timestamp)::date AND expense_date<(date_trunc('week',(current_date-($4::int*7))::timestamp)+interval '1 week')::date
      WHEN $2='monthly' THEN expense_date>=make_date($6::int,$5::int,1) AND expense_date<make_date($6::int,$5::int,1)+interval '1 month'
      WHEN $2='yearly' THEN expense_date>=make_date($6::int,1,1) AND expense_date<make_date($6::int+1,1,1)
      ELSE false END ORDER BY expense_date DESC,created_at DESC`,[req.actor!.id,period,date,weeksAgo,month,year]);
  return res.json(result.rows);
});
router.post('/my/expenses', authenticate, requirePermission('finance:own-expenses:manage'), async (req,res) => {
  const body=validate(staffExpenseSchema,req.body,res);if(!body)return;
  const result=await query(`INSERT INTO staff_expenses(staff_id,category,description,amount_ngn,expense_date,reference_number)
    VALUES($1,$2,$3,$4,$5,$6) RETURNING id,category,description,amount_ngn::text,expense_date,reference_number,created_at,updated_at,false AS is_imported`,
    [req.actor!.id,body.category,body.description,body.amountNgn,body.expenseDate,body.referenceNumber]);
  const expense=result.rows[0]!;await audit(req.actor!.id,'finance.staff_expense_created','staff_expense',expense.id,{category:body.category,amountNgn:body.amountNgn,expenseDate:body.expenseDate});
  return res.status(201).json(expense);
});
router.patch('/my/expenses/:id', authenticate, requirePermission('finance:own-expenses:manage'), async (req,res) => {
  const id=idSchema.safeParse(req.params.id);const body=validate(staffExpenseSchema,req.body,res);
  if(!id.success)return res.status(400).json({error:'Invalid expense id'});if(!body)return;
  const result=await query(`UPDATE staff_expenses SET category=$3,description=$4,amount_ngn=$5,expense_date=$6,reference_number=$7,updated_at=now()
    WHERE id=$1 AND staff_id=$2 AND deleted_at IS NULL RETURNING id,category,description,amount_ngn::text,expense_date,reference_number,created_at,updated_at,(source_legacy_expense_id IS NOT NULL) AS is_imported`,
    [id.data,req.actor!.id,body.category,body.description,body.amountNgn,body.expenseDate,body.referenceNumber]);
  if(!result.rows[0])return res.status(404).json({error:'Expense not found'});
  await audit(req.actor!.id,'finance.staff_expense_updated','staff_expense',id.data,{category:body.category,amountNgn:body.amountNgn,expenseDate:body.expenseDate});
  return res.json(result.rows[0]);
});
router.delete('/my/expenses/:id', authenticate, requirePermission('finance:own-expenses:manage'), async (req,res) => {
  const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid expense id'});
  const result=await query(`UPDATE staff_expenses SET deleted_at=now(),deleted_by=$2,updated_at=now() WHERE id=$1 AND staff_id=$2 AND deleted_at IS NULL RETURNING id`,[id.data,req.actor!.id]);
  if(!result.rows[0])return res.status(404).json({error:'Expense not found'});
  await audit(req.actor!.id,'finance.staff_expense_deleted','staff_expense',id.data,{});return res.json({ok:true});
});

router.get('/finance/entries', authenticate, requireAnyPermission(['finance:read','utility_requests:read']), async (_req,res) => {
  const result=await query(`SELECT f.*,s.full_name AS recorded_by FROM finance_entries f LEFT JOIN staff s ON s.id=f.recorded_by ORDER BY f.created_at DESC`);
  return res.json(result.rows);
});
router.get('/utilities/inventory',authenticate,requirePermission('utilities:read'),async(_req,res)=>res.json((await query(`SELECT u.id,u.name,u.base_unit,u.low_stock_limit,u.purchase_cost_per_unit,
 COALESCE(sum(CASE WHEN m.movement_type='received' THEN m.quantity WHEN m.movement_type='used' THEN -m.quantity ELSE m.quantity END),0) AS quantity_on_hand
 FROM utility_catalog u LEFT JOIN utility_stock_movements m ON m.utility_id=u.id GROUP BY u.id ORDER BY u.name`)).rows));
router.post('/utilities/inventory',authenticate,requirePermission('utilities:manage'),async(req,res)=>{const b=validate(utilityItemSchema,req.body,res);if(!b)return;const client=await pool.connect();try{await client.query('BEGIN');const item=await client.query(`INSERT INTO utility_catalog(name,base_unit,low_stock_limit,purchase_cost_per_unit) VALUES($1,$2,$3,$4) RETURNING *`,[b.name,b.baseUnit,b.lowStockLimit,b.purchaseCostPerUnit??null]);if((b.initialQuantity??0)>0)await client.query(`INSERT INTO utility_stock_movements(utility_id,actor_id,movement_type,quantity,notes) VALUES($1,$2,'received',$3,'Opening balance')`,[item.rows[0]!.id,req.actor!.id,b.initialQuantity]);await client.query('COMMIT');return res.status(201).json(item.rows[0]);}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}});
router.patch('/utilities/inventory/:id',authenticate,requirePermission('utilities:manage'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid utility id'});
 const b=validate(z.object({name:z.string().trim().min(1).max(120),baseUnit:z.string().trim().min(1).max(32),lowStockLimit:z.coerce.number().nonnegative(),quantityOnHand:z.coerce.number().nonnegative().max(1e12),purchaseCostPerUnit:z.number().nonnegative().nullable()}),req.body,res);if(!b)return;
 const client=await pool.connect();try{await client.query('BEGIN');
  const utility=await client.query('SELECT id FROM utility_catalog WHERE id=$1 FOR UPDATE',[id.data]);
  if(!utility.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Utility not found'})}
  const current=await client.query<{balance:string}>(`SELECT COALESCE(sum(CASE WHEN movement_type='received' THEN quantity WHEN movement_type='used' THEN -quantity ELSE quantity END),0) AS balance FROM utility_stock_movements WHERE utility_id=$1`,[id.data]);
  const before=Number(current.rows[0]?.balance??0),difference=b.quantityOnHand-before;
  await client.query('UPDATE utility_catalog SET name=$2,base_unit=$3,low_stock_limit=$4,purchase_cost_per_unit=$5 WHERE id=$1',[id.data,b.name,b.baseUnit,b.lowStockLimit,b.purchaseCostPerUnit]);
  if(Math.abs(difference)>0.0005)await client.query(`INSERT INTO utility_stock_movements(utility_id,actor_id,movement_type,quantity,notes) VALUES($1,$2,'adjustment',$3,$4)`,[id.data,req.actor!.id,difference,`Inventory correction: balance changed from ${before} to ${b.quantityOnHand} ${b.baseUnit}.`]);
  await client.query('COMMIT');await audit(req.actor!.id,'utility.updated','utility',id.data,{oldQuantity:before,newQuantity:b.quantityOnHand,purchaseCostPerUnit:b.purchaseCostPerUnit});return res.json({ok:true});
 }catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}
});
router.post('/utilities/movements',authenticate,requirePermission('utilities:manage'),async(req,res)=>{const b=validate(utilityMovementSchema,req.body,res);if(!b)return;const client=await pool.connect();try{await client.query('BEGIN');if(b.movementType==='used'){await client.query('SELECT id FROM utility_catalog WHERE id=$1 FOR UPDATE',[b.utilityId]);const stock=await client.query(`SELECT COALESCE(sum(CASE WHEN movement_type='received' THEN quantity WHEN movement_type='used' THEN -quantity ELSE quantity END),0) AS balance FROM utility_stock_movements WHERE utility_id=$1`,[b.utilityId]);if(Number(stock.rows[0]?.balance??0)<b.quantity){await client.query('ROLLBACK');return res.status(409).json({error:'Usage exceeds available utility balance'})}}const r=await client.query(`INSERT INTO utility_stock_movements(utility_id,actor_id,movement_type,quantity,notes) VALUES($1,$2,$3,$4,$5) RETURNING *`,[b.utilityId,req.actor!.id,b.movementType,b.quantity,b.notes]);await client.query('COMMIT');await audit(req.actor!.id,`utility.${b.movementType}`,'utility',b.utilityId,{quantity:b.quantity,notes:b.notes});return res.status(201).json(r.rows[0])}catch(e){await client.query('ROLLBACK');throw e}finally{client.release()}});
router.post('/finance/entries', authenticate, requireAnyPermission(['finance:expenses:manage','finance:manage']), async (req,res) => {
  const body=validate(financeEntrySchema,req.body,res); if(!body)return;
  const result=await query(`INSERT INTO finance_entries(entry_type,category,description,amount,status,reference_number,period_start,period_end,recorded_by)
    VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,'')::date,NULLIF($8,'')::date,$9) RETURNING *`,
    [body.entryType,body.category,body.description,body.amount,body.status,body.referenceNumber,body.periodStart??'',body.periodEnd??'',req.actor!.id]);
  const entry=result.rows[0]!;
  await audit(req.actor!.id,body.entryType==='utility_bill'?'finance.utility_recorded':'finance.fee_recorded','finance_entry',entry.id,{category:body.category,amount:body.amount,currency:'NGN'});
  return res.status(201).json(entry);
});

router.get('/app-settings',async(_req,res)=>{
 const result=await query('SELECT app_name,primary_color,sidebar_color,theme_colors,logo_data_url,updated_at FROM app_settings WHERE singleton_id=1');
 const row=result.rows[0] as {app_name:string;primary_color:string;sidebar_color:string;theme_colors:Partial<typeof defaultThemeColors>|null;logo_data_url:string|null;updated_at:string}|undefined;
 return res.json(row?{appName:row.app_name,primaryColor:row.primary_color.trim(),sidebarColor:row.sidebar_color.trim(),themeColors:{...defaultThemeColors,...row.theme_colors},logoDataUrl:row.logo_data_url,updatedAt:row.updated_at}:{appName:'Carepoint',primaryColor:'#276e61',sidebarColor:'#102f35',themeColors:defaultThemeColors,logoDataUrl:null,updatedAt:null});
});
router.put('/admin/app-settings',authenticate,requireAnyPermission(['system:settings:manage']),async(req,res)=>{
 const b=validate(appSettingsSchema,req.body,res);if(!b)return;
 const themeColors={...defaultThemeColors,...b.themeColors};
 const result=await query(`UPDATE app_settings SET app_name=$1,primary_color=$2,sidebar_color=$3,theme_colors=$4::jsonb,logo_data_url=$5,updated_by=$6,updated_at=now() WHERE singleton_id=1 RETURNING app_name,primary_color,sidebar_color,theme_colors,logo_data_url,updated_at`,[b.appName,b.primaryColor,b.sidebarColor,JSON.stringify(themeColors),b.logoDataUrl,req.actor!.id]);
 const row=result.rows[0] as {app_name:string;primary_color:string;sidebar_color:string;theme_colors:Partial<typeof defaultThemeColors>;logo_data_url:string|null;updated_at:string};
 await audit(req.actor!.id,'app.settings_updated','app_settings','1',{appName:b.appName,primaryColor:b.primaryColor,sidebarColor:b.sidebarColor,themeColors,logoUpdated:b.logoDataUrl!==null});
 return res.json({appName:row.app_name,primaryColor:row.primary_color.trim(),sidebarColor:row.sidebar_color.trim(),themeColors:{...defaultThemeColors,...row.theme_colors},logoDataUrl:row.logo_data_url,updatedAt:row.updated_at});
});
router.get('/admin/data-migrations',authenticate,requireAnyPermission(['system:migrations:read','system:migrations:run']),async(_req,res)=>{
 const result=await query('SELECT id,migration_key,status,details,error,started_at,finished_at FROM data_migration_runs ORDER BY started_at DESC LIMIT 10');return res.json(result.rows);
});
router.get('/admin/data-migrations/:id',authenticate,requireAnyPermission(['system:migrations:read','system:migrations:run']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid migration run id'});
 const result=await query('SELECT id,migration_key,status,details,error,started_at,finished_at FROM data_migration_runs WHERE id=$1',[id.data]);if(!result.rows[0])return res.status(404).json({error:'Migration run not found'});return res.json(result.rows[0]);
});
router.post('/admin/data-migrations/mongo',authenticate,requireAnyPermission(['system:migrations:run']),async(req,res)=>{
 const body=validate(z.object({mongoUri:z.string().trim().max(2048).optional().default('')}),req.body,res);if(!body)return;
 const mongoUri=body.mongoUri||undefined;
 if(mongoUri&&!/^mongodb(?:\+srv)?:\/\//i.test(mongoUri))return res.status(400).json({error:'MongoDB URI must start with mongodb:// or mongodb+srv://'});
 if(mongoMigrationActive)return res.status(409).json({error:'A MongoDB migration is already running'});
 mongoMigrationActive=true;
 try{
  const result=await query(`INSERT INTO data_migration_runs(migration_key,status,started_by) VALUES('mongo_to_postgresql','running',$1) RETURNING id,status,started_at`,[req.actor!.id]);
  const run=result.rows[0] as {id:string;status:string;started_at:string};
  await audit(req.actor!.id,'migration.mongo_started','data_migration_run',run.id,{steps:['schema','patients','staff','inventory','catalogs','clinical-notes','patient-vitals','patient-diagnoses','patient-medications','patient-prescriptions','patient-urine','antenatal-records','patient-lab-scan','patient-requests','billing-and-expenses']});
  void performMongoMigration(run.id,req.actor!.id,mongoUri);
  return res.status(202).json(run);
 }catch(error){mongoMigrationActive=false;throw error}
});

router.get('/admin/patient-card-billing',authenticate,requireAnyPermission(['services:read','patients:billing:manage','patients:read']),async(_req,res)=>{
 const result=await query('SELECT morning_start::text AS morning_start,evening_start::text AS evening_start,morning_amount_ngn,evening_amount_ngn,family_morning_amount_ngn,family_evening_amount_ngn,updated_at FROM patient_card_billing_config WHERE singleton_id=1');
 return res.json(result.rows[0]??null);
});
router.put('/admin/patient-card-billing',authenticate,requireAnyPermission(['patients:billing:manage','services:manage']),async(req,res)=>{
 const b=validate(patientCardBillingSchema,req.body,res);if(!b)return;
 if(b.morningStart===b.eveningStart)return res.status(400).json({error:'Morning and evening start times must be different'});
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const result=await client.query(`UPDATE patient_card_billing_config SET morning_start=$1::time,evening_start=$2::time,morning_amount_ngn=$3,evening_amount_ngn=$4,family_morning_amount_ngn=$5,family_evening_amount_ngn=$6,updated_by=$7,updated_at=now() WHERE singleton_id=1 RETURNING morning_start::text AS morning_start,evening_start::text AS evening_start,morning_amount_ngn,evening_amount_ngn,family_morning_amount_ngn,family_evening_amount_ngn,updated_at`,[b.morningStart,b.eveningStart,b.morningAmountNgn,b.eveningAmountNgn,b.familyMorningAmountNgn,b.familyEveningAmountNgn,req.actor!.id]);
  await client.query(`UPDATE billable_services SET rate_ngn=$1,active=true WHERE name='Morning card'`,[b.morningAmountNgn]);
  await client.query(`UPDATE billable_services SET rate_ngn=$1,active=true WHERE name='Evening card'`,[b.eveningAmountNgn]);
  await client.query(`UPDATE billable_services SET rate_ngn=COALESCE($1::numeric,rate_ngn),active=($1::numeric IS NOT NULL) WHERE name='Family morning card'`,[b.familyMorningAmountNgn]);
  await client.query(`UPDATE billable_services SET rate_ngn=COALESCE($1::numeric,rate_ngn),active=($1::numeric IS NOT NULL) WHERE name='Family evening card'`,[b.familyEveningAmountNgn]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.card_billing_configured','patient_card_billing_config','1',$2)`,[req.actor!.id,JSON.stringify(b)]);
  await client.query('COMMIT');return res.json(result.rows[0]);
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.get('/diagnoses',authenticate,requireAnyPermission(['diagnoses:read','patient_diagnoses:manage','clinical_notes:manage','patients:manage']),async(_req,res)=>res.json((await query('SELECT id,name,description,active,created_at FROM diagnosis_catalog WHERE active=true ORDER BY name')).rows));
router.post('/diagnoses',authenticate,requireAnyPermission(['diagnosis_catalog:manage','patients:manage']),async(req,res)=>{const b=validate(diagnosisSchema,req.body,res);if(!b)return;const result=await query(`INSERT INTO diagnosis_catalog(name,description,created_by) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *`,[b.name,b.description,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'That diagnosis is already in the catalogue'});await audit(req.actor!.id,'diagnosis.created','diagnosis_catalog',result.rows[0]!.id,{name:b.name});return res.status(201).json(result.rows[0]);});

router.get('/clinical-catalog',authenticate,requireAnyPermission(['services:read','investigations:request','patients:read']),async(req,res)=>{const type=String(req.query.type??'').trim();if(type&&!['service','test','scan'].includes(type))return res.status(400).json({error:'Invalid clinical catalogue type'});return res.json((await query(`SELECT id,item_type,name,description,price_ngn,active,created_at,updated_at FROM clinical_catalog_items WHERE active=true AND ($1='' OR item_type=$1) ORDER BY item_type,name`,[type])).rows)});
router.post('/clinical-catalog',authenticate,requireAnyPermission(['services:manage','patients:manage']),async(req,res)=>{const b=validate(clinicalCatalogSchema,req.body,res);if(!b)return;const result=await query(`INSERT INTO clinical_catalog_items(item_type,name,description,price_ngn,created_by) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING *`,[b.itemType,b.name,b.description,b.priceNgn,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'That item is already in the catalogue'});await audit(req.actor!.id,'clinical_catalog_item.created','clinical_catalog_items',result.rows[0]!.id,{itemType:b.itemType,name:b.name,priceNgn:b.priceNgn});return res.status(201).json(result.rows[0]);});

async function listInvestigationRequests(patientId?:string){
 const patientFilter=patientId?'WHERE r.patient_id=$1':'';const mongoPatientFilter=patientId?'WHERE m.patient_id=$1 OR m.patient_mongo_id=(SELECT p.mongo_id FROM patients p WHERE p.id=$1)':'';const args=patientId?[patientId]:[];
 const [local,legacy]=await Promise.all([
  query(`SELECT r.id,r.patient_id,r.catalog_item_id,r.item_type,r.item_name,r.item_description,r.price_ngn,r.status,r.requested_at::text AS requested_at,
    COALESCE(NULLIF(s.full_name,''),'Staff') AS requested_by_name,p.full_name AS patient_name,
    COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number) AS patient_number,p.patient_status,'local'::text AS source,r.result_text,r.result_attachments,r.result_uploaded_at
    FROM patient_investigation_requests r JOIN patients p ON p.id=r.patient_id LEFT JOIN staff s ON s.id=r.requested_by ${patientFilter}`,args),
  query(`SELECT m.source_key AS id,p.id AS patient_id,NULL::uuid AS catalog_item_id,
    CASE WHEN lower(m.request_type) LIKE '%scan%' THEN 'scan' ELSE 'test' END AS item_type,
    COALESCE(NULLIF(m.requests,''),'Unspecified request') AS item_name,''::text AS item_description,NULL::numeric AS price_ngn,
    COALESCE(NULLIF(m.status,''),'requested') AS status,COALESCE(NULLIF(m.time_stamp,''),m.created_at::text) AS requested_at,
    COALESCE(NULLIF(s.full_name,''),NULLIF(m.staff_name_snapshot,''),NULLIF(m.staff_reference,''),'Unknown staff') AS requested_by_name,
    COALESCE(p.full_name,'Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,m.patient_mongo_id) AS patient_number,
    COALESCE(p.patient_status,'outpatient') AS patient_status,'mongodb'::text AS source,m.result_text,m.result_attachments,m.result_uploaded_at
    FROM mongo_patient_requests m LEFT JOIN patients p ON p.id=m.patient_id OR (m.patient_id IS NULL AND p.mongo_id=m.patient_mongo_id) LEFT JOIN staff s ON s.id=m.staff_id ${mongoPatientFilter}`,args),
 ]);
 return [...local.rows,...legacy.rows].sort((a,b)=>Date.parse(String(b.requested_at))-Date.parse(String(a.requested_at)));
}
router.get('/investigation-requests',authenticate,requireAnyPermission(['investigations:read','investigations:process','investigations:results:manage']),async(_req,res)=>res.json((await query(`SELECT r.id,r.order_id,r.patient_id,r.item_type,r.item_name,r.item_description,r.price_ngn,r.status,r.payment_status,r.clinical_notes,r.requested_at,
 COALESCE(s.full_name,'Staff') AS requested_by_name,p.full_name AS patient_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number) AS patient_number,p.patient_status,
 b.full_name AS billing_name,COALESCE(st.full_name,'') AS processing_staff,r.processing_started_at,r.result_finalized_at,'local'::text AS source,r.result_text,r.result_attachments,r.result_uploaded_at
 FROM patient_investigation_requests r JOIN patients p ON p.id=r.patient_id JOIN patients b ON b.id=COALESCE(r.family_bill_patient_id,r.patient_id)
 LEFT JOIN staff s ON s.id=r.requested_by LEFT JOIN staff st ON st.id=r.processing_started_by
 WHERE r.payment_status='paid' AND r.status IN ('pending','in_progress','ready') ORDER BY r.requested_at DESC`)).rows));
router.get('/investigation-requests/:source/:id',authenticate,requireAnyPermission(['investigations:read','investigations:process','investigations:results:manage','patients:read']),async(req,res)=>{
 const source=investigationSourceSchema.safeParse(req.params.source);if(!source.success)return res.status(400).json({error:'Invalid request source'});const id=investigationId(source.data,req.params.id);if(!id.success)return res.status(400).json({error:'Invalid request id'});
 const table=source.data==='local'?'patient_investigation_requests':'mongo_patient_requests';const key=source.data==='local'?'id':'source_key';
 const result=await query(`SELECT r.id,r.patient_id,r.item_type,r.item_name,r.item_description,r.price_ngn,r.status,r.payment_status,r.clinical_notes,r.result_fields,r.requested_at,r.requested_by_name,r.patient_name,r.patient_number,r.patient_status,r.source,r.result_text,r.result_attachments,r.result_uploaded_at
  FROM (${source.data==='local'?`SELECT r.id,r.patient_id,r.item_type,r.item_name,r.item_description,r.price_ngn,r.status,r.payment_status,r.clinical_notes,r.result_fields,r.requested_at::text AS requested_at,COALESCE(NULLIF(s.full_name,''),'Staff') AS requested_by_name,p.full_name AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number) AS patient_number,p.patient_status,'local'::text AS source,r.result_text,r.result_attachments,r.result_uploaded_at FROM patient_investigation_requests r JOIN patients p ON p.id=r.patient_id LEFT JOIN staff s ON s.id=r.requested_by`:`SELECT m.source_key AS id,p.id AS patient_id,CASE WHEN lower(m.request_type) LIKE '%scan%' THEN 'scan' ELSE 'test' END AS item_type,COALESCE(NULLIF(m.requests,''),'Unspecified request') AS item_name,''::text AS item_description,NULL::numeric AS price_ngn,COALESCE(NULLIF(m.status,''),'historical') AS status,'legacy'::text AS payment_status,''::text AS clinical_notes,'{}'::jsonb AS result_fields,COALESCE(NULLIF(m.time_stamp,''),m.created_at::text) AS requested_at,COALESCE(NULLIF(s.full_name,''),NULLIF(m.staff_name_snapshot,''),NULLIF(m.staff_reference,''),'Unknown staff') AS requested_by_name,COALESCE(p.full_name,'Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,m.patient_mongo_id) AS patient_number,COALESCE(p.patient_status,'outpatient') AS patient_status,'mongodb'::text AS source,m.result_text,m.result_attachments,m.result_uploaded_at FROM mongo_patient_requests m LEFT JOIN patients p ON p.id=m.patient_id OR (m.patient_id IS NULL AND p.mongo_id=m.patient_mongo_id) LEFT JOIN staff s ON s.id=m.staff_id`}) r WHERE r.id=$1`,[id.data]);
 if(!result.rows[0])return res.status(404).json({error:'Investigation request not found'});return res.json(result.rows[0]);
});
router.post('/investigation-requests/:id/start',authenticate,requirePermission('investigations:process'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid investigation request'});
 const result=await query(`UPDATE patient_investigation_requests SET status='in_progress',processing_started_by=COALESCE(processing_started_by,$2),processing_started_at=COALESCE(processing_started_at,now()),updated_at=now() WHERE id=$1 AND payment_status='paid' AND status IN ('pending','in_progress') RETURNING id,status,processing_started_at`,[id.data,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'Only paid pending requests can be started'});await audit(req.actor!.id,'investigation.processing_started','investigation_request',id.data,{});return res.json(result.rows[0]);
});
router.delete('/investigation-requests/:source/:id',authenticate,requireAnyPermission(['investigations:delete','patients:manage']),async(req,res)=>{const source=investigationSourceSchema.safeParse(req.params.source);if(!source.success)return res.status(400).json({error:'Invalid request source'});const id=investigationId(source.data,req.params.id);if(!id.success)return res.status(400).json({error:'Invalid request id'});const table=source.data==='local'?'patient_investigation_requests':'mongo_patient_requests';const key=source.data==='local'?'id':'source_key';const deleted=await query(`DELETE FROM ${table} WHERE ${key}=$1 RETURNING ${key}`,[id.data]);if(!deleted.rows[0])return res.status(404).json({error:'Investigation request not found'});await audit(req.actor!.id,'patient.investigation_request_deleted','investigation_request',id.data,{source});return res.json({ok:true})});
router.put('/investigation-requests/:id/results',authenticate,requirePermission('investigations:results:manage'),async(req,res)=>{
 const b=validate(investigationResultSchema,req.body,res);if(!b)return;if(b.source!=='local')return res.status(403).json({error:'Imported history is read-only'});const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid investigation request'});
 const resultText=sanitizeResultHtml(b.resultText??'');let attachments=b.attachments??[];if(attachments.some(file=>!file.dataUrl.startsWith(`data:${file.mimeType};base64,`)&&!(file.mimeType.startsWith('image/')&&isStoredMediaUrl(file.dataUrl,'scans'))))return res.status(400).json({error:'Invalid attachment data'});
  if(!resultText.replace(/<[^>]*>/g,'').replace(/&nbsp;/gi,' ').trim()&&attachments.length===0&&Object.keys(b.resultFields??{}).length===0)return res.status(400).json({error:'Enter or attach a result'});
 if(attachments.reduce((total,file)=>total+file.dataUrl.length,0)>8_000_000)return res.status(413).json({error:'Attachments must total 6 MB or less'});
 const client=await pool.connect();try{await client.query('BEGIN');const locked=await client.query(`SELECT id,item_type,status,payment_status,result_text,result_fields,result_attachments FROM patient_investigation_requests WHERE id=$1 FOR UPDATE`,[id.data]);const previous=locked.rows[0];if(!previous){await client.query('ROLLBACK');return res.status(404).json({error:'Investigation request not found'})}if(previous.payment_status!=='paid'||!['in_progress','ready'].includes(previous.status)){await client.query('ROLLBACK');return res.status(409).json({error:'Start a paid request before entering its result'})}if(previous.item_type==='scan'&&!attachments.some(file=>file.mimeType.startsWith('image/'))){await client.query('ROLLBACK');return res.status(400).json({error:'Upload at least one scan image before saving the result'})}
  if(previous.item_type==='scan')attachments=await Promise.all(attachments.map(async file=>file.mimeType.startsWith('image/')&&file.dataUrl.startsWith('data:')?{...file,dataUrl:await persistImageDataUrl(file.dataUrl,'scans')}:file));
  const version=await client.query(`SELECT COALESCE(max(version_number),0)+1 AS next FROM investigation_result_versions WHERE request_id=$1`,[id.data]);const changeType=previous.status==='ready'?'edited':'draft_saved';await client.query(`INSERT INTO investigation_result_versions(request_id,version_number,result_text,result_fields,result_attachments,changed_by,change_type) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7)`,[id.data,version.rows[0]!.next,resultText,JSON.stringify(b.resultFields),JSON.stringify(attachments),req.actor!.id,changeType]);
  const saved=await client.query(`UPDATE patient_investigation_requests SET result_text=$2,result_fields=$3::jsonb,result_attachments=$4::jsonb,result_uploaded_by=$5,result_uploaded_at=now(),updated_at=now() WHERE id=$1 RETURNING id,status,result_text,result_fields,result_attachments,result_uploaded_at`,[id.data,resultText,JSON.stringify(b.resultFields),JSON.stringify(attachments),req.actor!.id]);await client.query('COMMIT');await audit(req.actor!.id,'investigation.result_saved','investigation_request',id.data,{version:version.rows[0]!.next,changeType});return res.json(saved.rows[0]);
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.post('/investigation-requests/:id/finalize',authenticate,requirePermission('investigations:results:manage'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid investigation request'});const result=await query(`UPDATE patient_investigation_requests SET status='ready',result_finalized_by=$2,result_finalized_at=now(),updated_at=now() WHERE id=$1 AND payment_status='paid' AND status='in_progress' AND (NULLIF(btrim(regexp_replace(result_text,'<[^>]*>','','g')),'') IS NOT NULL OR result_fields<>'{}'::jsonb OR jsonb_array_length(result_attachments)>0) RETURNING id,status,result_finalized_at`,[id.data,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'Save a result on an in-progress paid request before finalizing'});await audit(req.actor!.id,'investigation.result_finalized','investigation_request',id.data,{});return res.json(result.rows[0]);
});
router.get('/investigation-requests/:id/versions',authenticate,requireAnyPermission(['investigations:read','investigations:results:manage','patients:read']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid investigation request'});return res.json((await query(`SELECT v.*,s.full_name AS changed_by_name FROM investigation_result_versions v LEFT JOIN staff s ON s.id=v.changed_by WHERE v.request_id=$1 ORDER BY version_number DESC`,[id.data])).rows)});
router.get('/investigation-templates',authenticate,requireAnyPermission(['investigations:read','investigations:results:manage','investigations:templates:manage','patients:read']),async(req,res)=>{const type=String(req.query.type??'');if(!['test','scan'].includes(type))return res.status(400).json({error:'Choose test or scan template type'});return res.json((await query('SELECT id,name,item_type,fields,report_html,created_at,updated_at FROM investigation_templates WHERE active=true AND item_type=$1 ORDER BY name',[type])).rows)});
 router.post('/investigation-templates',authenticate,requirePermission('investigations:templates:manage'),async(req,res)=>{const body=validate(investigationTemplateSchema,req.body,res);if(!body)return;const result=await query('INSERT INTO investigation_templates(name,item_type,fields,report_html,created_by,updated_by) VALUES($1,$2,$3::jsonb,$4,$5,$5) RETURNING *',[body.name,body.itemType,JSON.stringify(body.fields??[]),sanitizeResultHtml(body.reportHtml??''),req.actor!.id]);await audit(req.actor!.id,'investigation.template_created','investigation_template',result.rows[0]!.id,{name:body.name,itemType:body.itemType});return res.status(201).json(result.rows[0])});
router.put('/investigation-templates/:id',authenticate,requirePermission('investigations:templates:manage'),async(req,res)=>{const id=idSchema.safeParse(req.params.id);const body=validate(investigationTemplateSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid template ID'});if(!body)return;const result=await query(`UPDATE investigation_templates SET name=$2,item_type=$3,fields=$4::jsonb,report_html=$5,updated_by=$6,updated_at=now() WHERE id=$1 AND active=true RETURNING *`,[id.data,body.name,body.itemType,JSON.stringify(body.fields??[]),sanitizeResultHtml(body.reportHtml??''),req.actor!.id]);if(!result.rows[0])return res.status(404).json({error:'Template not found'});await audit(req.actor!.id,'investigation.template_updated','investigation_template',id.data,{name:body.name,itemType:body.itemType});return res.json(result.rows[0])});
router.delete('/investigation-templates/:id',authenticate,requirePermission('investigations:templates:manage'),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid template ID'});const result=await query(`UPDATE investigation_templates SET active=false,updated_by=$2,updated_at=now() WHERE id=$1 AND active=true RETURNING id,name`,[id.data,req.actor!.id]);if(!result.rows[0])return res.status(404).json({error:'Template not found'});await audit(req.actor!.id,'investigation.template_archived','investigation_template',id.data,{});return res.json({ok:true})});

router.get('/antenatal-package-prices',authenticate,requireAnyPermission(['services:read','antenatal:pricing:manage','patients:read']),async(_req,res)=>res.json((await query('SELECT tier,price_ngn,updated_at FROM antenatal_package_prices ORDER BY CASE tier WHEN \'basic\' THEN 1 WHEN \'silver\' THEN 2 ELSE 3 END')).rows));
router.put('/antenatal-package-prices',authenticate,requireAnyPermission(['antenatal:pricing:manage']),async(req,res)=>{const b=validate(antenatalPackagePricesSchema,req.body,res);if(!b)return;const client=await pool.connect();try{await client.query('BEGIN');for(const tier of ['basic','silver','gold'] as const)await client.query('UPDATE antenatal_package_prices SET price_ngn=$2,updated_by=$3,updated_at=now() WHERE tier=$1',[tier,b[tier],req.actor!.id]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'antenatal.package_prices_updated','antenatal_package_prices',NULL,$2)`,[req.actor!.id,JSON.stringify(b)]);const prices=await client.query('SELECT tier,price_ngn,updated_at FROM antenatal_package_prices ORDER BY CASE tier WHEN \'basic\' THEN 1 WHEN \'silver\' THEN 2 ELSE 3 END');await client.query('COMMIT');return res.json(prices.rows)}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}});

router.get('/patients',authenticate,requirePermission('patients:read'),async(req,res)=>{
 const q=String(req.query.q??'').trim().slice(0,100);
 const cardType=String(req.query.cardType??'').toLowerCase();if(cardType&&!['all','regular','family','antenatal'].includes(cardType))return res.status(400).json({error:'Unknown patient card type'});
 const familyMatch=`(p.family_member_count>0 OR p.mongo_data->'family'='true'::jsonb OR NULLIF(btrim(COALESCE(p.mongo_data->>'familyid','')),'') IS NOT NULL)`;
 const antenatalMatch=`(jsonb_array_length(CASE WHEN jsonb_typeof(p.mongo_data->'anteNatalRecords')='array' THEN p.mongo_data->'anteNatalRecords' ELSE '[]'::jsonb END)>0 OR NULLIF(btrim(COALESCE(p.mongo_data->>'LMP','')),'') IS NOT NULL OR NULLIF(btrim(COALESCE(p.mongo_data->>'eddDate','')),'') IS NOT NULL OR NULLIF(btrim(COALESCE(p.mongo_data->>'dateOfBooking','')),'') IS NOT NULL OR NULLIF(btrim(COALESCE(p.mongo_data->>'subscribe','')),'') IS NOT NULL)`;
 const result=await query(`SELECT p.id,p.mongo_id,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number) AS patient_number,p.full_name,p.date_of_birth,p.sex,p.phone,p.patient_status,p.created_at,p.family_member_count,
   ARRAY_REMOVE(ARRAY[
     CASE WHEN jsonb_array_length(CASE WHEN jsonb_typeof(p.mongo_data->'anteNatalRecords')='array' THEN p.mongo_data->'anteNatalRecords' ELSE '[]'::jsonb END)>0
       OR NULLIF(btrim(COALESCE(p.mongo_data->>'LMP','')),'') IS NOT NULL
       OR NULLIF(btrim(COALESCE(p.mongo_data->>'eddDate','')),'') IS NOT NULL
       OR NULLIF(btrim(COALESCE(p.mongo_data->>'dateOfBooking','')),'') IS NOT NULL
       OR NULLIF(btrim(COALESCE(p.mongo_data->>'subscribe','')),'') IS NOT NULL THEN 'Antenatal' END,
     CASE WHEN ${familyMatch} THEN 'Family' END
   ],NULL) AS card_types,
   COALESCE(sum(c.amount_ngn),0) AS total_charges FROM patients p LEFT JOIN patient_charges c ON c.patient_id=p.id
 WHERE ($1='' OR p.full_name ILIKE '%'||$1||'%' OR p.patient_number ILIKE '%'||$1||'%' OR p.phone ILIKE '%'||$1||'%' OR COALESCE(p.mongo_id,'') ILIKE '%'||$1||'%' OR btrim(COALESCE(p.mongo_data->>'hop','')) ILIKE '%'||$1||'%')
   AND ($2='' OR $2='all' OR ($2='family' AND ${familyMatch}) OR ($2='antenatal' AND ${antenatalMatch}) OR ($2='regular' AND NOT ${familyMatch} AND NOT ${antenatalMatch}))
 GROUP BY p.id ORDER BY p.created_at DESC`,[q,cardType]); return res.json(result.rows);
});
router.get('/patients/:id',authenticate,requirePermission('patients:read'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const result=await query('SELECT * FROM patients WHERE id=$1',[id.data]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});return res.json(result.rows[0]);
});
router.get('/patients/:id/family-members',authenticate,requirePermission('patients:read'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const patientResult=await query('SELECT id,mongo_id,full_name,patient_number,patient_status,created_at,family_member_count,mongo_data FROM patients WHERE id=$1',[id.data]);
 const patient=patientResult.rows[0];if(!patient)return res.status(404).json({error:'Patient not found'});
 const mongoData=(patient.mongo_data??{}) as Record<string,unknown>;
 const familyId=String(mongoData.familyid??'').trim();
 const rootMongoId=familyId||(mongoData.family===true?String(patient.mongo_id??patient.id):'');
 if(!rootMongoId)return res.json({familyName:patient.full_name,rootPatientId:patient.id,createdAt:patient.created_at,memberCount:patient.family_member_count??0,members:[]});
 const rootResult=await query('SELECT id,mongo_id,full_name,patient_number,patient_status,created_at,family_member_count,mongo_data FROM patients WHERE mongo_id=$1 OR id::text=$1 ORDER BY CASE WHEN id=$2 THEN 0 ELSE 1 END LIMIT 1',[rootMongoId,id.data]);
 const root=rootResult.rows[0]??patient;
 const members=await query(`SELECT id,mongo_id,full_name,patient_number,patient_status,created_at FROM patients WHERE btrim(COALESCE(mongo_data->>'familyid',''))=$1 ORDER BY created_at,full_name`,[rootMongoId]);
 const rootData=(root.mongo_data??{}) as Record<string,unknown>;
 const sourceMemberCount=Number(rootData.members??root.family_member_count??members.rows.length)||members.rows.length;
 return res.json({familyName:root.full_name,rootPatientId:root.id,createdAt:root.created_at,memberCount:sourceMemberCount,members:members.rows});
});
router.post('/patients/:id/family-members',authenticate,requireAnyPermission(['patients:family:manage','patients:create','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(familyMemberSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid family card id'});if(!b)return;
 const client=await pool.connect();try{
  await client.query('BEGIN');
  const selected=await client.query('SELECT id,mongo_id,full_name,mongo_data,family_member_count FROM patients WHERE id=$1 FOR UPDATE',[id.data]);
  if(!selected.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Family card not found'})}
  const selectedPatient=selected.rows[0];const selectedData=(selectedPatient.mongo_data??{}) as Record<string,unknown>;
  const familyKey=String(selectedData.familyid??'').trim()||String(selectedPatient.mongo_id??selectedPatient.id);
  const rootResult=await client.query('SELECT id,mongo_id,full_name,mongo_data,family_member_count FROM patients WHERE mongo_id=$1 OR id::text=$1 LIMIT 1 FOR UPDATE',[familyKey]);
  const root=rootResult.rows[0];if(!root||!((root.mongo_data as Record<string,unknown>|null)?.family===true||Number(root.family_member_count)>0)){await client.query('ROLLBACK');return res.status(409).json({error:'This patient is not a family registration card'})}
  const canonicalFamilyKey=String(root.mongo_id??root.id);
  const members=await client.query(`SELECT count(*)::int AS count FROM patients WHERE btrim(COALESCE(mongo_data->>'familyid',''))=$1`,[canonicalFamilyKey]);
  const rootData=(root.mongo_data??{}) as Record<string,unknown>;
  const recordedCount=Math.max(Number(rootData.members??rootData.familyMemberCount??root.family_member_count)||0,members.rows[0]?.count??0);
  const newCount=recordedCount+1;
  const patient=await client.query(`INSERT INTO patients(patient_number,full_name,date_of_birth,age,age_type,sex,phone,address,religion,next_of_kin,next_of_kin_phone,mongo_data)
   VALUES(COALESCE(NULLIF($1,''),'FAM-MEM-'||lpad(nextval('patient_number_seq')::text,6,'0')),$2,NULLIF($3,'')::date,$4,NULLIF($5,''),$6,$7,$8,$9,$10,$11,$12::jsonb) RETURNING *`,[b.patientNumber??'',b.fullName,b.dateOfBirth??'',b.age??null,b.ageType??'',b.sex,b.phone,b.address,b.religion,b.nextOfKin,b.nextOfKinPhone,JSON.stringify({family:true,familyid:canonicalFamilyKey,familyMember:true})]);
  await client.query(`UPDATE patients SET family_member_count=$2,mongo_data=jsonb_set(jsonb_set(COALESCE(mongo_data,'{}'::jsonb),'{members}',to_jsonb($2::int),true),'{familyMemberCount}',to_jsonb($2::int),true) WHERE id=$1`,[root.id,newCount]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.family_member_registered','patient',$2,$3)`,[req.actor!.id,patient.rows[0]!.id,JSON.stringify({familyId:root.id,familyName:root.full_name,patientNumber:patient.rows[0]!.patient_number})]);
  await client.query('COMMIT');return res.status(201).json({patient:patient.rows[0],familyName:root.full_name,memberCount:newCount});
 }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release()}
});
router.patch('/patients/:id',authenticate,requireAnyPermission(['patients:update','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const b=validate(patientEditSchema,req.body,res);if(!b)return;
 const result=await query(`UPDATE patients SET patient_number=$2,full_name=$3,date_of_birth=NULLIF($4,'')::date,age=$5,age_type=NULLIF($6,''),sex=$7,phone=$8,address=$9,religion=$10,next_of_kin=$11,next_of_kin_phone=$12,patient_status=$13,family_member_count=$14,mongo_data=COALESCE($15::jsonb,mongo_data),discount_amount_ngn=$16,consultation_bill_service_id=NULLIF($17,'')::uuid,procedure_fee_ngn=$18 WHERE id=$1 RETURNING *`,[id.data,b.patientNumber,b.fullName,b.dateOfBirth??'',b.age??null,b.ageType??'',b.sex,b.phone,b.address,b.religion,b.nextOfKin,b.nextOfKinPhone,b.patientStatus,b.familyMemberCount,b.mongoData?JSON.stringify(b.mongoData):null,b.discountAmountNgn,b.consultationBillServiceId??'',b.procedureFeeNgn]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});
 await audit(req.actor!.id,'patient.updated','patient',id.data,{fields:Object.keys(b)});return res.json(result.rows[0]);
});
router.patch('/patients/:id/billing',authenticate,requireAnyPermission(['patients:billing:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const b=validate(patientBillingSchema,req.body,res);if(!b)return;
 const hasDiscount=b.discountAmountNgn!==undefined;const hasProcedureFee=b.procedureFeeNgn!==undefined;
 const result=await query(`UPDATE patients SET discount_amount_ngn=CASE WHEN $2 THEN $3 ELSE discount_amount_ngn END,procedure_fee_ngn=CASE WHEN $4 THEN $5 ELSE procedure_fee_ngn END WHERE id=$1 RETURNING *`,[id.data,hasDiscount,b.discountAmountNgn??0,hasProcedureFee,b.procedureFeeNgn??0]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});
 await audit(req.actor!.id,'patient.billing_updated','patient',id.data,{discountAmountNgn:hasDiscount?b.discountAmountNgn:undefined,procedureFeeNgn:hasProcedureFee?b.procedureFeeNgn:undefined});return res.json(result.rows[0]);
});
router.post('/patients/:id/urine-records',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientUrineRecordSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const result=await query('INSERT INTO patient_urine_records(patient_id,patient_mongo_id,source_entry_mongo_id,recorded_at_text,input,output,sign,remark,source_data) SELECT p.id,COALESCE(p.mongo_id,\'\'),$2,$3,$4,$5,$6,$7,$8::jsonb FROM patients p WHERE p.id=$1 RETURNING *',[id.data,randomUUID().replace(/-/g,'').slice(0,24),b.recorded_at_text,b.input,b.output,b.sign,b.remark,JSON.stringify(b)]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,'patient.urine_record_created','patient',id.data,{recordId:result.rows[0].id});return res.status(201).json(result.rows[0]);
});
router.patch('/patients/:id/urine-records/:recordId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const recordId=idSchema.safeParse(req.params.recordId);const b=validate(patientUrineRecordSchema,req.body,res);if(!id.success||!recordId.success)return res.status(400).json({error:'Invalid urine record id'});if(!b)return;
 const result=await query('UPDATE patient_urine_records SET recorded_at_text=$3,input=$4,output=$5,sign=$6,remark=$7,source_data=source_data||$8::jsonb,updated_at=now() WHERE id=$1 AND patient_id=$2 RETURNING *',[recordId.data,id.data,b.recorded_at_text,b.input,b.output,b.sign,b.remark,JSON.stringify(b)]);if(!result.rows[0])return res.status(404).json({error:'Urine record not found'});await audit(req.actor!.id,'patient.urine_record_updated','patient',id.data,{recordId:recordId.data});return res.json(result.rows[0]);
});
router.delete('/patients/:id/urine-records/:recordId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const recordId=idSchema.safeParse(req.params.recordId);if(!id.success||!recordId.success)return res.status(400).json({error:'Invalid urine record id'});
 const result=await query('DELETE FROM patient_urine_records WHERE id=$1 AND patient_id=$2 RETURNING id',[recordId.data,id.data]);if(!result.rows[0])return res.status(404).json({error:'Urine record not found'});await audit(req.actor!.id,'patient.urine_record_deleted','patient',id.data,{recordId:recordId.data});return res.status(204).end();
});
router.get('/patients/:id/urine-records',authenticate,requireAnyPermission(['patient_charts:read','patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query('SELECT u.id,u.patient_mongo_id,u.source_document_mongo_id,u.source_entry_mongo_id,u.recorded_at_text,u.input,u.output,u.sign,u.remark,u.created_at FROM patient_urine_records u WHERE u.patient_id=$1 OR EXISTS(SELECT 1 FROM patients p WHERE p.id=$1 AND p.mongo_id=u.patient_mongo_id) ORDER BY u.created_at DESC,u.id',[id.data])).rows);
});
router.post('/patients/:id/medications',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientMedicationRecordSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const result=await query('INSERT INTO patient_medications(patient_id,patient_mongo_id,source_entry_mongo_id,time_stamp,medication,dosage,route,oxygen,staff_id,staff_reference,staff_name_snapshot,remark,source_data) SELECT p.id,COALESCE(p.mongo_id,\'\'),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb FROM patients p WHERE p.id=$1 RETURNING *',[id.data,randomUUID().replace(/-/g,'').slice(0,24),b.time_stamp,b.medication,b.dosage,b.route,b.oxygen,req.actor!.id,req.actor!.id,req.actor!.full_name,b.remark,JSON.stringify(b)]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,'patient.medication_record_created','patient',id.data,{recordId:result.rows[0].id});return res.status(201).json(result.rows[0]);
});
router.patch('/patients/:id/medications/:recordId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const recordId=idSchema.safeParse(req.params.recordId);const b=validate(patientMedicationRecordSchema,req.body,res);if(!id.success||!recordId.success)return res.status(400).json({error:'Invalid medication record id'});if(!b)return;
 const result=await query('UPDATE patient_medications SET time_stamp=$3,medication=$4,dosage=$5,route=$6,oxygen=$7,remark=$8,source_data=source_data||$9::jsonb,updated_at=now() WHERE id=$1 AND patient_id=$2 RETURNING *',[recordId.data,id.data,b.time_stamp,b.medication,b.dosage,b.route,b.oxygen,b.remark,JSON.stringify(b)]);if(!result.rows[0])return res.status(404).json({error:'Medication record not found'});await audit(req.actor!.id,'patient.medication_record_updated','patient',id.data,{recordId:recordId.data});return res.json(result.rows[0]);
});
router.delete('/patients/:id/medications/:recordId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const recordId=idSchema.safeParse(req.params.recordId);if(!id.success||!recordId.success)return res.status(400).json({error:'Invalid medication record id'});
 const result=await query('DELETE FROM patient_medications WHERE id=$1 AND patient_id=$2 RETURNING id',[recordId.data,id.data]);if(!result.rows[0])return res.status(404).json({error:'Medication record not found'});await audit(req.actor!.id,'patient.medication_record_deleted','patient',id.data,{recordId:recordId.data});return res.status(204).end();
});
router.get('/patients/:id/medications',authenticate,requireAnyPermission(['patient_charts:read','patient_charts:manage','drug_history:read','drug_history:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT m.id,m.patient_mongo_id,m.source_document_mongo_id,m.source_entry_mongo_id,m.time_stamp,m.medication,m.dosage,m.route,m.oxygen,m.staff_reference,m.staff_name_snapshot AS staff_name,m.remark,m.created_at FROM patient_medications m WHERE m.patient_id=$1 OR EXISTS(SELECT 1 FROM patients p WHERE p.id=$1 AND p.mongo_id=m.patient_mongo_id) ORDER BY m.created_at DESC,m.id`,[id.data])).rows);
});
router.get('/patients/:id/chart-entries',authenticate,requireAnyPermission(['patient_charts:read','patient_charts:manage','consumable_requests:read','consumable_requests:manage','utility_requests:read','utility_requests:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT e.*,s.full_name AS recorded_by_name FROM patient_chart_entries e LEFT JOIN staff s ON s.id=e.recorded_by WHERE e.patient_id=$1 ORDER BY e.created_at DESC`,[id.data])).rows);
});
router.get('/patients/:id/lab-scan-records',authenticate,requireAnyPermission(['investigations:read','investigations:request','investigations:process','investigations:results:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT r.id,r.patient_id,r.patient_mongo_id,r.source_document_mongo_id,r.source_entry_mongo_id,r.source_result_mongo_id,r.source_database,r.source_collection,r.record_type,r.outer_date,r.time_stamp,r.oid,r.content,r.request,r.results,r.doctor_id,r.scan_id,r.test_name,r.photo1,r.photo2,r.photo3,r.photo4,r.photo5,r.photo6,r.created_at
   FROM patient_lab_scan_records r WHERE r.patient_id=$1 OR r.patient_mongo_id=(SELECT p.mongo_id FROM patients p WHERE p.id=$1) ORDER BY r.created_at DESC,r.id DESC`,[id.data])).rows);
});
router.get('/patients/:id/lab-scan-records/:recordId',authenticate,requireAnyPermission(['investigations:read','investigations:request','investigations:process','investigations:results:manage','patients:manage']),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);const recordId=idSchema.safeParse(req.params.recordId);
 if(!patientId.success||!recordId.success)return res.status(400).json({error:'Invalid patient or report id'});
 const result=await query(`SELECT r.id,r.patient_id,r.patient_mongo_id,r.source_document_mongo_id,r.source_entry_mongo_id,r.source_result_mongo_id,r.source_database,r.source_collection,r.record_type,r.outer_date,r.time_stamp,r.oid,r.content,r.request,r.results,r.doctor_id,r.scan_id,r.test_name,r.photo1,r.photo2,r.photo3,r.photo4,r.photo5,r.photo6,r.source_data,r.created_at,p.full_name AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,'') AS patient_number,p.date_of_birth::text AS patient_date_of_birth,p.sex AS patient_sex,p.address AS patient_address,p.phone AS patient_phone
   FROM patient_lab_scan_records r LEFT JOIN patients p ON p.id=r.patient_id OR (r.patient_id IS NULL AND p.mongo_id=r.patient_mongo_id)
   WHERE r.id=$1 AND (r.patient_id=$2 OR r.patient_mongo_id=(SELECT mongo_id FROM patients WHERE id=$2)) LIMIT 1`,[recordId.data,patientId.data]);
 if(!result.rows[0])return res.status(404).json({error:'Lab or scan report not found for this patient'});
 return res.json(result.rows[0]);
});
router.get('/patients/:id/investigation-requests',authenticate,requireAnyPermission(['investigations:read','investigations:request','investigations:process','investigations:results:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json(await listInvestigationRequests(id.data));
});
router.post('/patients/:id/investigation-requests',authenticate,requirePermission('investigations:request'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientInvestigationRequestSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const submittedIds=[...(b.catalogItemIds??[]),...(b.catalogItemId?[b.catalogItemId]:[])];if(new Set(submittedIds).size!==submittedIds.length)return res.status(400).json({error:'A test or scan cannot be added more than once to the same request'});const itemIds=submittedIds;const client=await pool.connect();
 try{await client.query('BEGIN');const patientResult=await client.query('SELECT id,full_name,mongo_id,mongo_data FROM patients WHERE id=$1 FOR SHARE',[id.data]);const patient=patientResult.rows[0];if(!patient){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}
  const data=(patient.mongo_data??{}) as Record<string,unknown>;const familyKey=String(data.familyid??'').trim();let billingPatientId=id.data;
  if(familyKey){const root=await client.query('SELECT id FROM patients WHERE mongo_id=$1 OR id::text=$1 ORDER BY CASE WHEN mongo_id=$1 THEN 0 ELSE 1 END LIMIT 1',[familyKey]);if(root.rows[0])billingPatientId=root.rows[0].id}
  const catalog=await client.query(`SELECT id,item_type,name,description,price_ngn FROM clinical_catalog_items WHERE id=ANY($1::uuid[]) AND active=true AND item_type IN ('test','scan')`,[itemIds]);if(catalog.rows.length!==itemIds.length){await client.query('ROLLBACK');return res.status(400).json({error:'One or more selected catalogue items are unavailable'})}
  const requestKey=b.requestKey??randomUUID();const order=await client.query(`INSERT INTO investigation_orders(patient_id,billing_patient_id,clinical_notes,created_by,idempotency_key) VALUES($1,$2,$3,$4,$5) ON CONFLICT(idempotency_key) DO NOTHING RETURNING id`,[id.data,billingPatientId,b.clinicalNotes,req.actor!.id,requestKey]);if(!order.rows[0]){const existing=await client.query(`SELECT id FROM investigation_orders WHERE idempotency_key=$1`,[requestKey]);if(!existing.rows[0]){await client.query('ROLLBACK');return res.status(409).json({error:'Request submission is already being processed'})}const existingItems=await client.query(`SELECT id,item_type,item_name,item_description,price_ngn,status FROM patient_investigation_requests WHERE order_id=$1 ORDER BY requested_at`,[existing.rows[0].id]);await client.query('COMMIT');return res.status(200).json({orderId:existing.rows[0].id,items:existingItems.rows,paymentStatus:'unpaid',duplicate:true})}const orderId=order.rows[0].id;const created=[] as Record<string,unknown>[];
  for(const item of catalog.rows){const saved=await client.query(`INSERT INTO patient_investigation_requests(patient_id,catalog_item_id,item_type,item_name,item_description,price_ngn,status,payment_status,clinical_notes,family_bill_patient_id,order_id,requested_by)
    VALUES($1,$2,$3,$4,$5,$6,'awaiting_payment','unpaid',$7,$8,$9,$10) RETURNING *`,[id.data,item.id,item.item_type,item.name,item.description,item.price_ngn,b.clinicalNotes,billingPatientId===id.data?null:billingPatientId,orderId,req.actor!.id]);created.push(saved.rows[0]!)}
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'investigation.order_created','investigation_order',$2,$3)`,[req.actor!.id,orderId,JSON.stringify({patientId:id.data,billingPatientId,itemIds,amountNgn:catalog.rows.reduce((total,item)=>total+Number(item.price_ngn),0)})]);await client.query('COMMIT');await publishStaffNotification({eventType:'investigation.requested',title:'Test or scan requested',message:`${req.actor!.full_name} requested ${catalog.rows.map(item=>String(item.name)).join(', ')} for ${patient.full_name}.`,patientId:id.data,actorId:req.actor!.id,entityType:'investigation_order',entityId:orderId,targetPermissions:['investigations:read','investigations:process','investigations:results:manage'],details:{patientName:patient.full_name,itemCount:catalog.rows.length,itemNames:catalog.rows.map(item=>String(item.name))}}).catch(error=>console.error('Could not publish investigation notification',error));await publishStaffNotification({eventType:'checkout.bill_created',title:'Investigation bill added',message:`A test or scan bill for ${patient.full_name} is waiting in Checkout.`,patientId:id.data,actorId:req.actor!.id,entityType:'investigation_order',entityId:orderId,targetPermissions:['checkout:read','checkout:payments:process','checkout:manage'],details:{patientName:patient.full_name,billType:'investigation'}}).catch(error=>console.error('Could not publish checkout notification',error));return res.status(201).json({orderId,items:created,paymentStatus:'unpaid'});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.get('/checkout/investigation-bills',authenticate,requireAnyPermission(['checkout:read','checkout:manage']),async(_req,res)=>res.json((await query(`SELECT o.id AS order_id,o.patient_id,o.billing_patient_id,o.payment_status,o.created_at,
 p.full_name AS patient_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number) AS patient_card_number,COALESCE(NULLIF(b.mongo_data->>'family',''),'') AS family_flag,b.full_name AS billing_name,
 COALESCE(NULLIF(b.mongo_data->>'hop',''),b.patient_number) AS billing_card_number,
 json_agg(json_build_object('id',r.id,'type',r.item_type,'name',r.item_name,'priceNgn',r.price_ngn,'status',r.status) ORDER BY r.item_name) AS items,
 sum(r.price_ngn)::numeric(14,2) AS total_ngn
 FROM investigation_orders o JOIN patient_investigation_requests r ON r.order_id=o.id JOIN patients p ON p.id=o.patient_id JOIN patients b ON b.id=o.billing_patient_id
 WHERE o.payment_status='unpaid' GROUP BY o.id,p.id,b.id ORDER BY o.created_at`,[])).rows));
router.get('/checkout/bills',authenticate,requireAnyPermission(['checkout:read','checkout:payments:process','checkout:debtors:manage','checkout:manage']),async(req,res)=>{const bucket=String(req.query.bucket??'main')==='debtors'?'debtors':'main';const result=await query(`SELECT bills.* FROM (
 SELECT 'investigation'::text AS bill_type,o.id::text AS bill_id,o.patient_id,o.billing_patient_id,p.full_name AS patient_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number) AS patient_card_number,b.full_name AS billing_name,COALESCE(NULLIF(b.mongo_data->>'hop',''),b.patient_number) AS billing_card_number,o.created_at,sum(r.price_ngn)::numeric(14,2) AS total_ngn,
 json_agg(json_build_object('id',r.id,'name',r.item_name,'category',CASE WHEN r.item_type='test' THEN 'Laboratory test' ELSE 'Scan' END,'quantity','1','amount',r.price_ngn,'details',r.item_description) ORDER BY r.item_name) AS items
 FROM investigation_orders o JOIN patient_investigation_requests r ON r.order_id=o.id JOIN patients p ON p.id=o.patient_id JOIN patients b ON b.id=o.billing_patient_id WHERE o.payment_status='unpaid' GROUP BY o.id,p.id,b.id
 UNION ALL
 SELECT 'medication',dp.id::text,dp.patient_id,dp.patient_id,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),dp.prescribed_at,dp.bill_amount_ngn,
 json_build_array(json_build_object('id',dp.id,'name',d.name||' '||d.strength,'category','Medication','quantity',dp.prescribed_quantity||' '||dp.prescribed_unit,'amount',dp.bill_amount_ngn,'details',concat_ws(' · ',dp.dose,dp.frequency,dp.duration)))
 FROM drug_prescriptions dp JOIN patients p ON p.id=dp.patient_id JOIN drug_catalog d ON d.id=dp.drug_id WHERE dp.payment_status='awaiting_payment'
 UNION ALL
 SELECT 'consumable',r.id::text,r.patient_id,r.patient_id,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),r.created_at,r.bill_amount_ngn,
 json_build_array(json_build_object('id',r.id,'name',c.name,'category','Consumable','quantity',r.quantity||' '||r.unit_name,'amount',r.bill_amount_ngn,'details',r.notes))
 FROM patient_consumable_requests r JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id WHERE r.payment_status='awaiting_payment'
 UNION ALL
 SELECT 'utility',r.id::text,r.patient_id,r.patient_id,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),r.created_at,r.bill_amount_ngn,
 json_build_array(json_build_object('id',r.id,'name',u.name,'category','Utility','quantity',r.quantity||' '||u.base_unit,'amount',r.bill_amount_ngn,'details',r.notes))
 FROM patient_utility_requests r JOIN patients p ON p.id=r.patient_id JOIN utility_catalog u ON u.id=r.utility_id WHERE r.payment_status='awaiting_payment'
 UNION ALL
 SELECT 'service',c.id::text,c.patient_id,c.patient_id,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),c.created_at,c.amount_ngn,
 json_build_array(json_build_object('id',c.id,'name',s.name,'category',CASE WHEN s.name ILIKE '%consumable%' THEN 'Consumable' WHEN s.name ILIKE '%utility%' OR s.name ILIKE '%electric%' OR s.name ILIKE '%bed%' OR s.name ILIKE '%oxygen%' THEN 'Utility / facility service' ELSE 'Service' END,'quantity',c.quantity||' '||s.billing_unit,'amount',c.amount_ngn,'details',c.notes))
 FROM patient_charges c JOIN billable_services s ON s.id=c.service_id JOIN patients p ON p.id=c.patient_id WHERE c.payment_status='unpaid'
 ) bills WHERE EXISTS(SELECT 1 FROM checkout_debtor_bills d WHERE d.bill_type=bills.bill_type AND d.bill_id::text=bills.bill_id AND d.status='open')=($1='debtors') ORDER BY bills.created_at DESC`,[bucket]);
 const imported=await query(`SELECT b.mongo_id,COALESCE(b.patient_id,p.id) AS patient_id,p.id AS billing_patient_id,COALESCE(p.full_name,b.source_document->>'name','Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id,'') AS patient_card_number,COALESCE(p.full_name,b.source_document->>'name','Unlinked patient') AS billing_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id,'') AS billing_card_number,b.bill_type,b.status,b.payment_status,b.payment_mode,b.instruction,b.services,b.financials,b.bill_date,COALESCE(b.paid_at,b.bill_date,b.imported_at) AS created_at,EXISTS(SELECT 1 FROM checkout_debtor_bills d WHERE d.bill_type='legacy' AND d.bill_id=b.mongo_id AND d.status='open') AS explicitly_debtor FROM legacy_bills b LEFT JOIN patients p ON p.id=b.patient_id OR (b.patient_id IS NULL AND p.mongo_id=b.patient_mongo_id) WHERE p.id IS NOT NULL AND upper(trim(COALESCE(b.status,''))) IN ('PENDING','AWAITING','APPROVE','DEBTORS') AND upper(trim(COALESCE(b.payment_status,'')))<>'PAID' AND upper(trim(COALESCE(b.status,''))) NOT IN ('DISAPPROVE','DISAPPROVED','CANCELLED','CANCELED','VOID','REFUNDED') ORDER BY COALESCE(b.bill_date,b.imported_at) DESC`);
 const legacy=imported.rows.filter(row=>bucket==='debtors'?(String(row.status).toUpperCase()==='DEBTORS'||row.explicitly_debtor):(String(row.status).toUpperCase()!=='DEBTORS'&&!row.explicitly_debtor)).map(row=>{const total=legacyBillTotal(row.services)??legacyBillTotal(row.financials);return {bill_type:'legacy',bill_id:String(row.mongo_id).trim(),patient_id:String(row.patient_id),billing_patient_id:String(row.billing_patient_id),patient_name:String(row.patient_name),patient_card_number:String(row.patient_card_number),billing_name:String(row.billing_name),billing_card_number:String(row.billing_card_number),created_at:row.created_at,total_ngn:total===null?'0.00':total.toFixed(2),amount_available:total!==null,items:legacyCheckoutItems(row.services,row.instruction)}});
 return res.json([...result.rows,...legacy].sort((a,b)=>new Date(b.created_at).getTime()-new Date(a.created_at).getTime()))});
router.get('/checkout/church-bills',authenticate,requireAnyPermission(['checkout:church:read','checkout:read','checkout:manage']),async(_req,res)=>{
 const native=await query(`SELECT * FROM (
  SELECT 'investigation'::text AS bill_type,o.id::text AS bill_id,p.full_name AS patient_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number) AS patient_card_number,pay.amount_ngn::text AS amount_ngn,pay.payment_method,pay.reference,pay.paid_at,s.full_name AS cashier,
   COALESCE((SELECT json_agg(json_build_object('name',r.item_name,'price',r.price_ngn,'totalPrice',r.price_ngn,'quantity',1,'dosage',''))::text FROM patient_investigation_requests r WHERE r.order_id=o.id),'[]') AS items
  FROM investigation_payments pay JOIN investigation_orders o ON o.id=pay.order_id JOIN patients p ON p.id=o.billing_patient_id LEFT JOIN staff s ON s.id=pay.received_by WHERE upper(trim(pay.payment_method))='CHURCH'
  UNION ALL
  SELECT 'medication',dp.id::text,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),pay.amount_ngn::text,pay.payment_method,pay.reference,pay.paid_at,s.full_name,json_build_array(json_build_object('name',concat_ws(' ',d.name,NULLIF(d.strength,'')),'price',round(pay.amount_ngn/NULLIF(dp.prescribed_quantity,0),2),'totalPrice',pay.amount_ngn,'quantity',dp.prescribed_quantity,'dosage',dp.dose,'time',dp.frequency,'days',dp.duration))::text
  FROM drug_prescription_payments pay JOIN drug_prescriptions dp ON dp.id=pay.prescription_id JOIN patients p ON p.id=dp.patient_id JOIN drug_catalog d ON d.id=dp.drug_id LEFT JOIN staff s ON s.id=pay.received_by WHERE upper(trim(pay.payment_method))='CHURCH'
  UNION ALL
  SELECT 'consumable',r.id::text,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),pay.amount_ngn::text,pay.payment_method,pay.reference,pay.paid_at,s.full_name,json_build_array(json_build_object('name',c.name,'price',round(pay.amount_ngn/NULLIF(r.quantity,0),2),'totalPrice',pay.amount_ngn,'quantity',r.quantity,'unit',r.unit_name,'dosage',''))::text
  FROM patient_consumable_request_payments pay JOIN patient_consumable_requests r ON r.id=pay.request_id JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id LEFT JOIN staff s ON s.id=pay.received_by WHERE upper(trim(pay.payment_method))='CHURCH'
  UNION ALL
  SELECT 'utility',r.id::text,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),pay.amount_ngn::text,pay.payment_method,pay.reference,pay.paid_at,s.full_name,json_build_array(json_build_object('name',u.name,'price',round(pay.amount_ngn/NULLIF(r.quantity,0),2),'totalPrice',pay.amount_ngn,'quantity',r.quantity,'unit',u.base_unit,'dosage',''))::text
  FROM patient_utility_request_payments pay JOIN patient_utility_requests r ON r.id=pay.request_id JOIN patients p ON p.id=r.patient_id JOIN utility_catalog u ON u.id=r.utility_id LEFT JOIN staff s ON s.id=pay.received_by WHERE upper(trim(pay.payment_method))='CHURCH'
  UNION ALL
  SELECT 'service',c.id::text,p.full_name,COALESCE(NULLIF(p.mongo_data->>'hop',''),p.patient_number),pay.amount_ngn::text,pay.payment_method,pay.reference,pay.paid_at,s.full_name,json_build_array(json_build_object('name',svc.name,'price',c.rate_ngn,'totalPrice',pay.amount_ngn,'quantity',c.quantity,'unit',svc.billing_unit,'dosage',''))::text
  FROM patient_charge_payments pay JOIN patient_charges c ON c.id=pay.charge_id JOIN patients p ON p.id=c.patient_id JOIN billable_services svc ON svc.id=c.service_id LEFT JOIN staff s ON s.id=pay.received_by WHERE upper(trim(pay.payment_method))='CHURCH'
 ) church_transactions ORDER BY paid_at DESC`);
 const legacy=await query(`SELECT b.mongo_id,b.bill_type,b.bill_date,b.paid_at,b.payment_mode,b.instruction,b.services,b.financials,COALESCE(p.full_name,b.source_document->>'name','Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id) AS patient_card_number,COALESCE(NULLIF(st.full_name,''),NULLIF(b.source_document->>'cashier',''),NULLIF(b.source_document->>'staff',''),'Unassigned') AS cashier FROM legacy_bills b LEFT JOIN patients p ON p.id=b.patient_id OR (b.patient_id IS NULL AND p.mongo_id=b.patient_mongo_id) LEFT JOIN staff st ON st.mongo_id=COALESCE(b.source_document->>'cashier',b.source_document->>'staff') OR st.id::text=COALESCE(b.source_document->>'cashier',b.source_document->>'staff') WHERE upper(trim(COALESCE(b.payment_mode,'')))='CHURCH' AND (upper(COALESCE(b.status,''))='PAID' OR upper(COALESCE(b.payment_status,''))='PAID') ORDER BY COALESCE(b.paid_at,b.bill_date) DESC`);
 const imported=legacy.rows.map(row=>({bill_type:String(row.bill_type||'Legacy bill'),bill_id:String(row.mongo_id).trim(),patient_name:String(row.patient_name),patient_card_number:String(row.patient_card_number||''),amount_ngn:legacyBillTotal(row.services)??legacyBillTotal(row.financials),payment_method:String(row.payment_mode),reference:'',paid_at:row.paid_at??row.bill_date,cashier:String(row.cashier),items:typeof row.services==='string'?row.services:JSON.stringify(row.services??[])}));
 return res.json([...native.rows,...imported].sort((a,b)=>new Date(b.paid_at).getTime()-new Date(a.paid_at).getTime()));
});
router.post('/checkout/bills/debtors',authenticate,requireAnyPermission(['checkout:debtors:manage','checkout:manage']),async(req,res)=>{
 const body=validate(z.object({type:z.enum(['investigation','medication','consumable','utility','service','legacy']),id:z.string().trim().min(1).max(64)}),req.body,res);if(!body)return;if(body.type!=='legacy'&&!idSchema.safeParse(body.id).success)return res.status(400).json({error:'Invalid bill id'});if(body.type==='legacy'&&!/^[a-f\d]{24}$/i.test(body.id))return res.status(400).json({error:'Invalid legacy bill id'});const client=await pool.connect();
 try{await client.query('BEGIN');let patientId='';let billingPatientId='';let amount='0';
  if(body.type==='legacy'){const row=await client.query<{patient_id:string;services:unknown;financials:unknown;status:string;payment_status:string|null}>('SELECT patient_id,services,financials,status,payment_status FROM legacy_bills WHERE mongo_id=$1 AND upper(trim(COALESCE(status,\'\'))) IN (\'PENDING\',\'AWAITING\',\'APPROVE\',\'DEBTORS\') AND upper(trim(COALESCE(payment_status,\'\')))<>\'PAID\' FOR UPDATE',[body.id]);if(!row.rows[0]?.patient_id)throw new Error('This imported bill is no longer outstanding or has no linked patient.');const total=legacyBillTotal(row.rows[0].services)??legacyBillTotal(row.rows[0].financials);if(total===null)throw new Error('This imported bill has no recoverable amount and cannot be moved to Debtors.');patientId=row.rows[0].patient_id;billingPatientId=patientId;amount=total.toFixed(2);await client.query(`UPDATE legacy_bills SET status='DEBTORS',updated_at=now() WHERE mongo_id=$1`,[body.id]);}
  else if(body.type==='investigation'){const row=await client.query<{patient_id:string;billing_patient_id:string}>('SELECT patient_id,billing_patient_id FROM investigation_orders WHERE id=$1 AND payment_status=\'unpaid\' FOR UPDATE',[body.id]);if(!row.rows[0])throw new Error('This bill is no longer outstanding. Refresh Checkout and try again.');patientId=row.rows[0].patient_id;billingPatientId=row.rows[0].billing_patient_id;const total=await client.query<{amount:string}>('SELECT COALESCE(sum(price_ngn),0)::text AS amount FROM patient_investigation_requests WHERE order_id=$1',[body.id]);amount=total.rows[0]?.amount??'0';}
  else if(body.type==='medication'){const row=await client.query<{patient_id:string;bill_amount_ngn:string}>('SELECT patient_id,bill_amount_ngn FROM drug_prescriptions WHERE id=$1 AND payment_status=\'awaiting_payment\' FOR UPDATE',[body.id]);if(!row.rows[0])throw new Error('This bill is no longer outstanding. Refresh Checkout and try again.');patientId=row.rows[0].patient_id;billingPatientId=patientId;amount=row.rows[0].bill_amount_ngn;}
  else if(body.type==='consumable'){const row=await client.query<{patient_id:string;bill_amount_ngn:string}>('SELECT patient_id,bill_amount_ngn FROM patient_consumable_requests WHERE id=$1 AND payment_status=\'awaiting_payment\' FOR UPDATE',[body.id]);if(!row.rows[0])throw new Error('This bill is no longer outstanding. Refresh Checkout and try again.');patientId=row.rows[0].patient_id;billingPatientId=patientId;amount=row.rows[0].bill_amount_ngn;}
  else if(body.type==='utility'){const row=await client.query<{patient_id:string;bill_amount_ngn:string}>('SELECT patient_id,bill_amount_ngn FROM patient_utility_requests WHERE id=$1 AND payment_status=\'awaiting_payment\' FOR UPDATE',[body.id]);if(!row.rows[0])throw new Error('This bill is no longer outstanding. Refresh Checkout and try again.');patientId=row.rows[0].patient_id;billingPatientId=patientId;amount=row.rows[0].bill_amount_ngn;}
  else{const row=await client.query<{patient_id:string;amount_ngn:string}>('SELECT patient_id,amount_ngn FROM patient_charges WHERE id=$1 AND payment_status=\'unpaid\' FOR UPDATE',[body.id]);if(!row.rows[0])throw new Error('This bill is no longer outstanding. Refresh Checkout and try again.');patientId=row.rows[0].patient_id;billingPatientId=patientId;amount=row.rows[0].amount_ngn;}
  const debtor=await client.query('INSERT INTO checkout_debtor_bills(bill_type,bill_id,patient_id,billing_patient_id,amount_ngn,recorded_by) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(bill_type,bill_id) DO NOTHING RETURNING id',[body.type,body.id,patientId,billingPatientId,amount,req.actor!.id]);if(!debtor.rows[0])throw new Error('This bill is already listed as a debtor.');await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'checkout.bill_marked_debtor','checkout_debtor_bill',$2,$3)`,[req.actor!.id,debtor.rows[0].id,JSON.stringify({billType:body.type,billId:body.id,patientId,amountNgn:amount})]);await client.query('COMMIT');return res.status(201).json({ok:true,id:debtor.rows[0].id});
 }catch(error){await client.query('ROLLBACK');if(error instanceof Error&&/no longer outstanding|already listed|no recoverable amount|no linked patient/.test(error.message))return res.status(409).json({error:error.message});throw error}finally{client.release()}
});
router.post('/checkout/bills/pay',authenticate,requireAnyPermission(['checkout:payments:process','checkout:manage']),async(req,res)=>{
 const schema=z.object({bills:z.array(z.object({type:z.enum(['investigation','medication','consumable','utility','service','legacy']),id:z.string().trim().min(1).max(64)})).min(1).max(200),paymentMethod:z.string().trim().min(1).max(40),reference:z.string().trim().max(120).default('')});const body=validate(schema,req.body,res);if(!body)return;if(body.bills.some(bill=>bill.type==='legacy'?!/^[a-f\d]{24}$/i.test(bill.id):!idSchema.safeParse(bill.id).success))return res.status(400).json({error:'One or more bill ids are invalid'});const client=await pool.connect();
 try{await client.query('BEGIN');const completed=[] as {type:string;id:string;amount:string;patientName:string;label:string}[];
  for(const bill of body.bills){if(bill.type==='legacy'){const row=await client.query<{mongo_id:string;patient_name:string;services:unknown;financials:unknown}>('SELECT b.mongo_id,p.full_name AS patient_name,b.services,b.financials FROM legacy_bills b JOIN patients p ON p.id=b.patient_id WHERE b.mongo_id=$1 AND upper(trim(COALESCE(b.status,\'\'))) IN (\'PENDING\',\'AWAITING\',\'APPROVE\',\'DEBTORS\') AND upper(trim(COALESCE(b.payment_status,\'\')))<>\'PAID\' FOR UPDATE OF b',[bill.id]);if(!row.rows[0])throw new Error('One selected imported bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];const total=legacyBillTotal(x.services)??legacyBillTotal(x.financials);if(total===null)throw new Error('One selected imported bill has no recoverable amount and cannot be paid.');await client.query(`UPDATE legacy_bills SET status='PAID',payment_status='PAID',payment_mode=$2,paid_at=now(),paid_by=$3,updated_at=now() WHERE mongo_id=$1`,[bill.id,body.paymentMethod,req.actor!.id]);completed.push({type:bill.type,id:bill.id,amount:total.toFixed(2),patientName:x.patient_name,label:'Imported patient bill'});
   }else if(bill.type==='investigation'){const row=await client.query<{id:string;patient_name:string;amount:string}>(`SELECT o.id,p.full_name AS patient_name,(SELECT sum(r.price_ngn)::numeric(14,2) FROM patient_investigation_requests r WHERE r.order_id=o.id) AS amount FROM investigation_orders o JOIN patients p ON p.id=o.billing_patient_id WHERE o.id=$1 AND o.payment_status='unpaid' FOR UPDATE OF o`,[bill.id]);if(!row.rows[0])throw new Error('One selected investigation bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];await client.query('INSERT INTO investigation_payments(order_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[x.id,x.amount,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`UPDATE investigation_orders SET payment_status='paid' WHERE id=$1`,[x.id]);await client.query(`UPDATE patient_investigation_requests SET payment_status='paid',status='pending',updated_at=now() WHERE order_id=$1`,[x.id]);completed.push({type:bill.type,id:x.id,amount:x.amount,patientName:x.patient_name,label:'Laboratory / scan bill'});
   }else if(bill.type==='medication'){const row=await client.query<{id:string;patient_name:string;bill_amount_ngn:string}>(`SELECT dp.id,dp.patient_name,dp.bill_amount_ngn FROM drug_prescriptions dp WHERE dp.id=$1 AND dp.payment_status='awaiting_payment' FOR UPDATE`,[bill.id]);if(!row.rows[0])throw new Error('One selected medication bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];await client.query('INSERT INTO drug_prescription_payments(prescription_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[x.id,x.bill_amount_ngn,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`UPDATE drug_prescriptions SET payment_status='paid',workflow_status=CASE WHEN workflow_status='checkout_pending' THEN 'pharmacy_queue' ELSE workflow_status END,updated_at=now() WHERE id=$1`,[x.id]);completed.push({type:bill.type,id:x.id,amount:x.bill_amount_ngn,patientName:x.patient_name,label:'Medication bill'});
   }else if(bill.type==='consumable'){const row=await client.query<{id:string;patient_name:string;bill_amount_ngn:string;name:string}>(`SELECT r.id,p.full_name AS patient_name,r.bill_amount_ngn,c.name FROM patient_consumable_requests r JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id WHERE r.id=$1 AND r.payment_status='awaiting_payment' FOR UPDATE OF r`,[bill.id]);if(!row.rows[0])throw new Error('One selected consumable bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];await client.query('INSERT INTO patient_consumable_request_payments(request_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[x.id,x.bill_amount_ngn,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`UPDATE patient_consumable_requests SET payment_status='paid',workflow_status=CASE WHEN workflow_status='checkout_pending' THEN 'consumables_queue' ELSE workflow_status END,updated_at=now() WHERE id=$1`,[x.id]);completed.push({type:bill.type,id:x.id,amount:x.bill_amount_ngn,patientName:x.patient_name,label:x.name});
   }else if(bill.type==='utility'){const row=await client.query<{id:string;utility_id:string;quantity:string;patient_name:string;bill_amount_ngn:string;name:string}>(`SELECT r.id,r.utility_id,r.quantity,p.full_name AS patient_name,r.bill_amount_ngn,u.name FROM patient_utility_requests r JOIN patients p ON p.id=r.patient_id JOIN utility_catalog u ON u.id=r.utility_id WHERE r.id=$1 AND r.payment_status='awaiting_payment' FOR UPDATE OF r`,[bill.id]);if(!row.rows[0])throw new Error('One selected utility bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];await client.query('SELECT id FROM utility_catalog WHERE id=$1 FOR UPDATE',[x.utility_id]);const stock=await client.query<{available:string}>(`SELECT COALESCE(sum(CASE WHEN movement_type='received' THEN quantity WHEN movement_type='used' THEN -quantity ELSE quantity END),0)::text AS available FROM utility_stock_movements WHERE utility_id=$1`,[x.utility_id]);if(Number(stock.rows[0]?.available??0)+0.0005<Number(x.quantity))throw new Error(`One selected utility bill is no longer payable because ${x.name} is out of stock. Refresh Checkout and try again.`);await client.query('INSERT INTO patient_utility_request_payments(request_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[x.id,x.bill_amount_ngn,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`INSERT INTO utility_stock_movements(utility_id,actor_id,movement_type,quantity,notes) VALUES($1,$2,'used',$3,$4)`,[x.utility_id,req.actor!.id,x.quantity,`Issued to ${x.patient_name} after Checkout payment (request ${x.id})`]);await client.query(`UPDATE patient_utility_requests SET payment_status='paid',workflow_status='issued',issued_by=$2,issued_at=now(),updated_at=now() WHERE id=$1`,[x.id,req.actor!.id]);completed.push({type:bill.type,id:x.id,amount:x.bill_amount_ngn,patientName:x.patient_name,label:x.name});
   }else{const row=await client.query<{id:string;patient_name:string;amount_ngn:string;name:string}>(`SELECT c.id,p.full_name AS patient_name,c.amount_ngn,s.name FROM patient_charges c JOIN patients p ON p.id=c.patient_id JOIN billable_services s ON s.id=c.service_id WHERE c.id=$1 AND c.payment_status='unpaid' FOR UPDATE OF c`,[bill.id]);if(!row.rows[0])throw new Error('One selected service bill is no longer unpaid. Refresh Checkout and try again.');const x=row.rows[0];await client.query('INSERT INTO patient_charge_payments(charge_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[x.id,x.amount_ngn,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`UPDATE patient_charges SET payment_status='paid' WHERE id=$1`,[x.id]);completed.push({type:bill.type,id:x.id,amount:x.amount_ngn,patientName:x.patient_name,label:x.name});}await client.query(`UPDATE checkout_debtor_bills SET status='paid',paid_at=now(),paid_by=$3,payment_method=$4,payment_reference=$5 WHERE bill_type=$1 AND bill_id=$2 AND status='open'`,[bill.type,bill.id,req.actor!.id,body.paymentMethod,body.reference]);}
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,details) VALUES($1,'checkout.unified_payment','checkout',$2)`,[req.actor!.id,JSON.stringify({paymentMethod:body.paymentMethod,reference:body.reference,bills:completed})]);await client.query('COMMIT');for(const bill of completed)await publishStaffNotification({eventType:'transaction.created',title:'Payment recorded',message:`${req.actor!.full_name} recorded a ${bill.label.toLowerCase()} payment for ${bill.patientName}.`,patientId:null,actorId:req.actor!.id,entityType:'checkout_bill',entityId:bill.id,targetPermissions:['finance:transactions:read','finance:read'],details:{patientName:bill.patientName,billType:bill.type,amountNgn:bill.amount,paymentMethod:body.paymentMethod}}).catch(error=>console.error('Could not publish transaction notification',error));return res.json({ok:true,bills:completed,totalNgn:completed.reduce((sum,item)=>sum+Number(item.amount),0),paymentMethod:body.paymentMethod,reference:body.reference});
 }catch(error){await client.query('ROLLBACK');if(error instanceof Error&&/One selected/.test(error.message))return res.status(409).json({error:error.message});throw error}finally{client.release()}
});
router.post('/checkout/investigation-bills/:orderId/pay',authenticate,requireAnyPermission(['checkout:payments:process','checkout:manage']),async(req,res)=>{
 const orderId=idSchema.safeParse(req.params.orderId);const body=validate(investigationPaymentSchema,req.body,res);if(!orderId.success)return res.status(400).json({error:'Invalid investigation bill'});if(!body)return;const client=await pool.connect();
 try{await client.query('BEGIN');const order=await client.query(`SELECT o.id,o.payment_status,(SELECT sum(r.price_ngn)::numeric(14,2) FROM patient_investigation_requests r WHERE r.order_id=o.id) AS total_ngn FROM investigation_orders o WHERE o.id=$1 FOR UPDATE`,[orderId.data]);if(!order.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Investigation bill not found'})}if(order.rows[0].payment_status!=='unpaid'){await client.query('ROLLBACK');return res.status(409).json({error:'This investigation bill has already been paid or closed'})}
  await client.query(`INSERT INTO investigation_payments(order_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)`,[orderId.data,order.rows[0].total_ngn,body.paymentMethod,body.reference,req.actor!.id]);await client.query(`UPDATE investigation_orders SET payment_status='paid' WHERE id=$1`,[orderId.data]);await client.query(`UPDATE patient_investigation_requests SET payment_status='paid',status='pending',updated_at=now() WHERE order_id=$1`,[orderId.data]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'investigation.payment_confirmed','investigation_order',$2,$3)`,[req.actor!.id,orderId.data,JSON.stringify({amountNgn:order.rows[0].total_ngn,paymentMethod:body.paymentMethod,reference:body.reference})]);await client.query('COMMIT');return res.json({ok:true,orderId:orderId.data,status:'pending'});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.get('/patients/:id/antenatal',authenticate,requireAnyPermission(['antenatal:manage','antenatal:read','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const [profile,operations,records,assessments,labour,baby]=await Promise.all([
  query('SELECT * FROM antenatal_profiles WHERE patient_id=$1',[id.data]),
  query('SELECT * FROM antenatal_operations WHERE patient_id=$1 ORDER BY position,created_at',[id.data]),
  query('SELECT * FROM antenatal_records WHERE patient_id=$1 ORDER BY position,created_at',[id.data]),
  query('SELECT * FROM antenatal_assessments WHERE patient_id=$1 ORDER BY created_at,source_mongo_id',[id.data]),
  query('SELECT * FROM antenatal_labour_records WHERE patient_id=$1 ORDER BY position,created_at',[id.data]),
  query('SELECT * FROM antenatal_baby_vitals WHERE patient_id=$1 ORDER BY position,created_at',[id.data]),
 ]);
 return res.json({profile:profile.rows[0]??null,operations:operations.rows,records:records.rows,assessments:assessments.rows,labour:labour.rows,baby:baby.rows});
});
router.put('/patients/:id/antenatal/profile',authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(antenatalEditableProfileSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const client=await pool.connect();try{await client.query('BEGIN');
  const patient=await client.query(`UPDATE patients SET full_name=$2,date_of_birth=NULLIF($3,'')::date,age=$4,age_type=$5,sex=$6,address=$7,religion=$8,phone=$9,next_of_kin=$10,next_of_kin_phone=$11,mongo_data=COALESCE(mongo_data,'{}'::jsonb)||$12::jsonb WHERE id=$1 RETURNING id`,[id.data,b.fullName,b.dateOfBirth,b.age===''?null:b.age,b.ageType,b.sex,b.address,b.religion,b.phone,b.nextOfKin,b.nextOfKinPhone,JSON.stringify({subscribe:b.subscription,center:b.center,specialPoints:b.special_points,sect:b.sect,tribe:b.tribe,spousePhone:b.spouse_phone,nextOfKinAddress:b.next_of_kin_address,dateOfBooking:b.date_of_booking,occupation:b.occupation,educationLevel:b.education_level,maritalStatus:b.marital_status,ageAtMarriage:b.age_at_marriage,LMP:b.lmp,eddByUss:b.edd_by_uss,eddDate:b.edd_date,AverageMonthlyFamilyIncome:b.average_monthly_family_income,heartDisease:b.heart_disease,kidneyDisease:b.kidney_disease,Diabetes:b.diabetes,ChestDisease:b.chest_disease,Covid:b.covid,PreviousePregnancies:b.previous_pregnancies,NoOfLivingChildren:b.no_of_living_children,NumberOfOperations:b.number_of_operations})]);
  if(!patient.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}
  const profile=await client.query(`INSERT INTO antenatal_profiles(patient_id,subscription,center,special_points,sect,tribe,spouse_phone,next_of_kin_address,date_of_booking,occupation,education_level,marital_status,age_at_marriage,lmp,edd_by_uss,edd_date,average_monthly_family_income,heart_disease,kidney_disease,diabetes,chest_disease,covid,previous_pregnancies,no_of_living_children,number_of_operations,source_data,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26::jsonb,now()) ON CONFLICT(patient_id) DO UPDATE SET subscription=EXCLUDED.subscription,center=EXCLUDED.center,special_points=EXCLUDED.special_points,sect=EXCLUDED.sect,tribe=EXCLUDED.tribe,spouse_phone=EXCLUDED.spouse_phone,next_of_kin_address=EXCLUDED.next_of_kin_address,date_of_booking=EXCLUDED.date_of_booking,occupation=EXCLUDED.occupation,education_level=EXCLUDED.education_level,marital_status=EXCLUDED.marital_status,age_at_marriage=EXCLUDED.age_at_marriage,lmp=EXCLUDED.lmp,edd_by_uss=EXCLUDED.edd_by_uss,edd_date=EXCLUDED.edd_date,average_monthly_family_income=EXCLUDED.average_monthly_family_income,heart_disease=EXCLUDED.heart_disease,kidney_disease=EXCLUDED.kidney_disease,diabetes=EXCLUDED.diabetes,chest_disease=EXCLUDED.chest_disease,covid=EXCLUDED.covid,previous_pregnancies=EXCLUDED.previous_pregnancies,no_of_living_children=EXCLUDED.no_of_living_children,number_of_operations=EXCLUDED.number_of_operations,source_data=antenatal_profiles.source_data||EXCLUDED.source_data,updated_at=now() RETURNING *`,[id.data,b.subscription,b.center,b.special_points,b.sect,b.tribe,b.spouse_phone,b.next_of_kin_address,b.date_of_booking,b.occupation,b.education_level,b.marital_status,b.age_at_marriage,b.lmp,b.edd_by_uss,b.edd_date,b.average_monthly_family_income,b.heart_disease,b.kidney_disease,b.diabetes,b.chest_disease,b.covid,b.previous_pregnancies,b.no_of_living_children,b.number_of_operations,JSON.stringify(b)]);
  await client.query('COMMIT');await audit(req.actor!.id,'patient.antenatal_profile_updated','patient',id.data,{});return res.json(profile.rows[0]);
 }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release()}
});
router.post('/patients/:id/antenatal/assessments',authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(antenatalAssessmentSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const keys=Object.keys(b).filter(key=>key!=='physical_exam_rows');const cols=keys.join(',');const vals=keys.map((_,i)=>`$${i+5}`).join(',');const result=await query(`INSERT INTO antenatal_assessments(patient_id,source_mongo_id,source_uid,${cols},source_data) SELECT $1,$2,$3,${vals},$4::jsonb WHERE EXISTS(SELECT 1 FROM patients WHERE id=$1) RETURNING *`,[id.data,`local-${randomUUID()}`,'',JSON.stringify(b),...keys.map(key=>b[key as keyof typeof b])]);if(!result.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,'patient.antenatal_assessment_created','patient',id.data,{});return res.status(201).json(result.rows[0]);
});
router.patch('/patients/:id/antenatal/assessments/:assessmentId',authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const rowId=idSchema.safeParse(req.params.assessmentId);const b=validate(antenatalAssessmentSchema,req.body,res);if(!id.success||!rowId.success)return res.status(400).json({error:'Invalid antenatal assessment id'});if(!b)return;const keys=Object.keys(b).filter(key=>key!=='physical_exam_rows');const assignments=keys.map((key,i)=>`${key}=$${i+3}`).join(',');const result=await query(`UPDATE antenatal_assessments SET ${assignments},source_data=source_data||$${keys.length+3}::jsonb,updated_at=now() WHERE id=$1 AND patient_id=$2 RETURNING *`,[rowId.data,id.data,...keys.map(key=>b[key as keyof typeof b]),JSON.stringify(b)]);if(!result.rows[0])return res.status(404).json({error:'Antenatal assessment not found'});await audit(req.actor!.id,'patient.antenatal_assessment_updated','patient',id.data,{assessmentId:rowId.data});return res.json(result.rows[0]);
});
async function mutateAntenatalRow(req:import('express').Request,res:import('express').Response,kind:'operations'|'records',action:'create'|'update'){
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const table=kind==='operations'?'antenatal_operations':'antenatal_records';const schema=kind==='operations'?antenatalOperationSchema:antenatalRecordSchema;const event=`patient.antenatal_${kind}_${action==='create'?'created':'updated'}`;
 const parsed=schema.safeParse(req.body);if(!parsed.success)return res.status(400).json({error:'Invalid antenatal row',details:parsed.error.issues});const body=parsed.data as Record<string,string>;const keys=Object.keys(body);
 if(action==='create'){const row=await query(`INSERT INTO ${table}(patient_id,source_mongo_id,source_uid,position,source_data,${keys.join(',')}) SELECT $1,$2,'',COALESCE((SELECT max(position)+1 FROM ${table} WHERE patient_id=$1),0),$3::jsonb,${keys.map((_,i)=>`$${i+4}`).join(',')} WHERE EXISTS(SELECT 1 FROM patients WHERE id=$1) RETURNING *`,[id.data,`local-${randomUUID()}`,JSON.stringify(body),...keys.map(key=>body[key])]);if(!row.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,event,'patient',id.data,{rowId:row.rows[0].id});return res.status(201).json(row.rows[0])}
 const rowId=idSchema.safeParse(req.params.rowId);if(!rowId.success)return res.status(400).json({error:'Invalid antenatal row id'});const result=await query(`UPDATE ${table} SET ${keys.map((key,i)=>`${key}=$${i+3}`).join(',')},source_data=source_data||$${keys.length+3}::jsonb WHERE id=$1 AND patient_id=$2 RETURNING *`,[rowId.data,id.data,...keys.map(key=>body[key]),JSON.stringify(body)]);if(!result.rows[0])return res.status(404).json({error:'Antenatal row not found'});await audit(req.actor!.id,event,'patient',id.data,{rowId:rowId.data});return res.json(result.rows[0]);
}
for(const kind of ['operations','records'] as const){router.post(`/patients/:id/antenatal/${kind}`,authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),(req,res)=>mutateAntenatalRow(req,res,kind,'create'));router.patch(`/patients/:id/antenatal/${kind}/:rowId`,authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),(req,res)=>mutateAntenatalRow(req,res,kind,'update'))}
async function mutateAntenatalNumericRow(req:import('express').Request,res:import('express').Response,kind:'labour'|'baby',action:'create'|'update'){
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const table=kind==='labour'?'antenatal_labour_records':'antenatal_baby_vitals';const schema=kind==='labour'?antenatalLabourSchema:antenatalBabySchema;const b=validate(schema,req.body,res) as Record<string,string|number|null>|undefined;if(!b)return;const keys=Object.keys(b);
 if(action==='create'){const row=await query(`INSERT INTO ${table}(patient_id,source_mongo_id,source_uid,position,source_data,${keys.join(',')}) SELECT $1,$2,'',COALESCE((SELECT max(position)+1 FROM ${table} WHERE patient_id=$1),0),$3::jsonb,${keys.map((_,i)=>`$${i+4}`).join(',')} WHERE EXISTS(SELECT 1 FROM patients WHERE id=$1) RETURNING *`,[id.data,`local-${randomUUID()}`,JSON.stringify(b),...keys.map(key=>b[key])]);if(!row.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,`patient.antenatal_${kind}_created`,'patient',id.data,{rowId:row.rows[0].id});return res.status(201).json(row.rows[0])}
 const rowId=idSchema.safeParse(req.params.rowId);if(!rowId.success)return res.status(400).json({error:'Invalid antenatal row id'});const result=await query(`UPDATE ${table} SET ${keys.map((key,i)=>`${key}=$${i+3}`).join(',')},source_data=source_data||$${keys.length+3}::jsonb WHERE id=$1 AND patient_id=$2 RETURNING *`,[rowId.data,id.data,...keys.map(key=>b[key]),JSON.stringify(b)]);if(!result.rows[0])return res.status(404).json({error:'Antenatal row not found'});await audit(req.actor!.id,`patient.antenatal_${kind}_updated`,'patient',id.data,{rowId:rowId.data});return res.json(result.rows[0]);
}
for(const kind of ['labour','baby'] as const){router.post(`/patients/:id/antenatal/${kind}`,authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),(req,res)=>mutateAntenatalNumericRow(req,res,kind,'create'));router.patch(`/patients/:id/antenatal/${kind}/:rowId`,authenticate,requireAnyPermission(['antenatal:manage','patients:manage']),(req,res)=>mutateAntenatalNumericRow(req,res,kind,'update'))}
router.post('/patients/:id/chart-entries',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientChartEntrySchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const result=await query(`INSERT INTO patient_chart_entries(patient_id,section,title,details,recorded_by) SELECT $1,$2,$3,$4,$5 WHERE EXISTS(SELECT 1 FROM patients WHERE id=$1) RETURNING *`,[id.data,b.section,b.title,b.details,req.actor!.id]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});await audit(req.actor!.id,'patient.chart_entry_added','patient',id.data,{section:b.section,title:b.title});return res.status(201).json(result.rows[0]);
});
router.patch('/patients/:id/chart-entries/:entryId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const entryId=idSchema.safeParse(req.params.entryId);const b=validate(patientChartEntrySchema,req.body,res);if(!id.success||!entryId.success)return res.status(400).json({error:'Invalid patient chart entry id'});if(!b)return;
 const result=await query(`UPDATE patient_chart_entries SET section=$3,title=$4,details=$5,updated_at=now() WHERE id=$1 AND patient_id=$2 RETURNING *`,[entryId.data,id.data,b.section,b.title,b.details]);if(!result.rows[0])return res.status(404).json({error:'Patient chart entry not found'});await audit(req.actor!.id,'patient.chart_entry_updated','patient',id.data,{entryId:entryId.data,section:b.section});return res.json(result.rows[0]);
});
router.delete('/patients/:id/chart-entries/:entryId',authenticate,requireAnyPermission(['patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const entryId=idSchema.safeParse(req.params.entryId);if(!id.success||!entryId.success)return res.status(400).json({error:'Invalid patient chart entry id'});
 const result=await query('DELETE FROM patient_chart_entries WHERE id=$1 AND patient_id=$2 RETURNING section,title',[entryId.data,id.data]);if(!result.rows[0])return res.status(404).json({error:'Patient chart entry not found'});await audit(req.actor!.id,'patient.chart_entry_deleted','patient',id.data,{entryId:entryId.data,...result.rows[0]});return res.status(204).end();
});
router.get('/patients/:id/clinical-notes',authenticate,requireAnyPermission(['clinical_notes:read','clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT n.id,n.note_at,n.diagnosis,n.note_text,n.doctor_mongo_id,COALESCE(NULLIF(s.full_name,''),NULLIF(n.doctor_name_snapshot,''),'Unknown doctor') AS doctor_name
   FROM patient_clinical_notes n LEFT JOIN staff s ON s.id=n.doctor_staff_id WHERE n.patient_id=$1 ORDER BY n.note_at DESC NULLS LAST,n.created_at DESC`,[id.data])).rows);
});
router.get('/patients/:id/vitals',authenticate,requireAnyPermission(['vitals:read','vitals:manage','patient_charts:read','patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT v.id,v.recorded_at_text,v.blood_pressure,v.pulse,v.temperature,v.height,v.weight,v.bmi,v.spo,v.oxygen,v.respiratory,v.rbs,v.staff_mongo_id,
   COALESCE(NULLIF(s.full_name,''),NULLIF(v.staff_name_snapshot,''),'Unknown staff') AS staff_name
   FROM patient_vitals v LEFT JOIN staff s ON s.id=v.staff_id WHERE v.patient_id=$1 ORDER BY v.created_at DESC,v.id`,[id.data])).rows);
});
router.post('/patients/:id/vitals',authenticate,requireAnyPermission(['vitals:manage','patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientVitalEditSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const patient=(await query<{id:string;mongo_id:string|null;full_name:string}>('SELECT id,mongo_id,full_name FROM patients WHERE id=$1',[id.data])).rows[0];if(!patient)return res.status(404).json({error:'Patient not found'});
 const result=await query(`INSERT INTO patient_vitals(patient_id,patient_mongo_id,recorded_at_text,blood_pressure,pulse,temperature,height,weight,bmi,spo,oxygen,respiratory,rbs,staff_id,staff_mongo_id,staff_name_snapshot,source_data)
  SELECT p.id,COALESCE(p.mongo_id,''),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,s.id,COALESCE(s.mongo_id::text,''),s.full_name,$14::jsonb FROM patients p JOIN staff s ON s.id=$2 WHERE p.id=$1
  RETURNING id,recorded_at_text,blood_pressure,pulse,temperature,height,weight,bmi,spo,oxygen,respiratory,rbs,staff_name_snapshot AS staff_name`,[id.data,req.actor!.id,b.date,b.bloodPressure,b.pulse,b.temperature,b.height,b.weight,b.bmi,b.spo,b.oxygen,b.respiratory,b.rbs,JSON.stringify(b)]);
 const vital=result.rows[0];if(!vital)return res.status(404).json({error:'Patient or staff record not found'});await audit(req.actor!.id,'patient.vital_added','patient',id.data,{vitalId:vital.id,date:b.date});
 if(/nurse|nursing/i.test(`${req.actor!.department??''} ${req.actor!.roles.join(' ')}`))await publishStaffNotification({eventType:'patient.vital_added',title:'New patient vitals recorded',message:`${req.actor!.full_name} recorded new vitals for ${patient.full_name}.`,patientId:id.data,actorId:req.actor!.id,entityType:'patient_vital',entityId:vital.id,targetPermissions:['notifications:doctor'],details:{patientName:patient.full_name,date:b.date}}).catch(error=>console.error('Could not publish vital notification',error));
 return res.status(201).json(vital);
});
router.get('/patients/:id/diagnoses',authenticate,requireAnyPermission(['diagnoses:read','patient_diagnoses:manage','clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT d.id,d.name,d.confirmation_type,d.timestamp_value::text AS timestamp_value,
   COALESCE(NULLIF(s.full_name,''),NULLIF(d.staff_name_snapshot,''),NULLIF(d.staff_reference,''),'Unknown staff') AS staff_name
   FROM patient_diagnoses d LEFT JOIN staff s ON s.id=d.staff_id WHERE d.patient_id=$1 ORDER BY d.timestamp_value DESC NULLS LAST,d.created_at DESC`,[id.data])).rows);
});
router.get('/diagnosis-analytics',authenticate,requireAnyPermission(['diagnoses:read','patient_diagnoses:manage','clinical_notes:manage','patients:manage','roles:manage']),async(req,res)=>{
 const rawYear=String(req.query.year??'all').trim();const year=rawYear==='all'?null:Number(rawYear);if(year!==null&&(!Number.isInteger(year)||year<1900||year>2200))return res.status(400).json({error:'Year must be All time or a valid year'});
 const dataCte=`WITH diagnosis_data AS (
   SELECT d.name,COALESCE(NULLIF(btrim(d.confirmation_type),''),'Unspecified') AS confirmation_type,
     COALESCE(NULLIF(s.full_name,''),NULLIF(d.staff_name_snapshot,''),NULLIF(d.staff_reference,''),'Unknown staff') AS staff_name,
     COALESCE(NULLIF(p.full_name,''),'Patient not linked') AS patient_name,
     COALESCE(NULLIF(d.patient_id::text,''),NULLIF(d.patient_mongo_id,'')) AS patient_key,
     CASE WHEN d.timestamp_value IS NULL THEN d.created_at
       WHEN d.timestamp_value>100000000000 THEN to_timestamp((d.timestamp_value/1000)::double precision)
       ELSE to_timestamp(d.timestamp_value::double precision) END AS recorded_at
   FROM patient_diagnoses d LEFT JOIN staff s ON s.id=d.staff_id LEFT JOIN patients p ON p.id=d.patient_id
 )`;
 const where=`($1::int IS NULL OR EXTRACT(YEAR FROM recorded_at AT TIME ZONE 'Africa/Lagos')=$1)`;
 const [years,summary,topDiagnoses,confirmationTypes,monthlyTrend,topStaff,recent]=await Promise.all([
  query(`WITH diagnosis_data AS (SELECT CASE WHEN timestamp_value IS NULL THEN created_at WHEN timestamp_value>100000000000 THEN to_timestamp((timestamp_value/1000)::double precision) ELSE to_timestamp(timestamp_value::double precision) END AS recorded_at FROM patient_diagnoses) SELECT DISTINCT EXTRACT(YEAR FROM recorded_at AT TIME ZONE 'Africa/Lagos')::int AS year FROM diagnosis_data WHERE recorded_at IS NOT NULL ORDER BY year DESC`),
  query(`${dataCte} SELECT COUNT(*)::int AS total_diagnoses,COUNT(DISTINCT patient_key)::int AS unique_patients,COUNT(*) FILTER(WHERE lower(confirmation_type)='history')::int AS history_confirmed,COUNT(*) FILTER(WHERE lower(confirmation_type)='test')::int AS test_confirmed,COUNT(*) FILTER(WHERE lower(confirmation_type) NOT IN ('history','test'))::int AS other_confirmation FROM diagnosis_data WHERE ${where}`,[year]),
  query(`${dataCte} SELECT name,COUNT(*)::int AS count,COUNT(DISTINCT patient_key)::int AS patients FROM diagnosis_data WHERE ${where} GROUP BY name ORDER BY count DESC,lower(name) LIMIT 10`,[year]),
  query(`${dataCte} SELECT confirmation_type AS name,COUNT(*)::int AS count FROM diagnosis_data WHERE ${where} GROUP BY confirmation_type ORDER BY count DESC,lower(confirmation_type)`,[year]),
  query(`${dataCte} SELECT date_trunc('month',recorded_at AT TIME ZONE 'Africa/Lagos')::date::text AS month,COUNT(*)::int AS count FROM diagnosis_data WHERE ${where} AND ($1::int IS NOT NULL OR recorded_at >= now()-interval '12 months') GROUP BY 1 ORDER BY 1`,[year]),
  query(`${dataCte} SELECT staff_name AS name,COUNT(*)::int AS count,COUNT(DISTINCT patient_key)::int AS patients FROM diagnosis_data WHERE ${where} GROUP BY staff_name ORDER BY count DESC,lower(staff_name) LIMIT 8`,[year]),
  query(`${dataCte} SELECT name,confirmation_type,staff_name,recorded_at,patient_name FROM diagnosis_data WHERE ${where} ORDER BY recorded_at DESC NULLS LAST LIMIT 12`,[year]),
 ]);
 return res.json({year:year??'all',availableYears:years.rows.map(row=>Number(row.year)),summary:summary.rows[0]??{total_diagnoses:0,unique_patients:0,history_confirmed:0,test_confirmed:0,other_confirmation:0},topDiagnoses:topDiagnoses.rows,confirmationTypes:confirmationTypes.rows,monthlyTrend:monthlyTrend.rows,topStaff:topStaff.rows,recent:recent.rows});
});
router.get('/patients/:id/daily-check',authenticate,requireAnyPermission(['patients:visits:manage','patient_activity:read','patients:read']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const result=await query<{patient_status:'inpatient'|'outpatient'|'emergency';has_clinical_note_today:boolean;has_diagnosis_today:boolean;has_checkin_today:boolean;activity_date:string}>(`SELECT p.patient_status,
   (EXISTS(SELECT 1 FROM patient_clinical_notes n WHERE n.patient_id=p.id AND (n.note_at AT TIME ZONE 'Africa/Lagos')::date=(now() AT TIME ZONE 'Africa/Lagos')::date) OR EXISTS(SELECT 1 FROM patient_clinical_note_drafts d WHERE d.patient_id=p.id AND (d.updated_at AT TIME ZONE 'Africa/Lagos')::date=(now() AT TIME ZONE 'Africa/Lagos')::date)) AS has_clinical_note_today,
   EXISTS(SELECT 1 FROM patient_diagnoses d WHERE d.patient_id=p.id AND d.timestamp_value IS NOT NULL AND (to_timestamp((CASE WHEN d.timestamp_value>100000000000 THEN d.timestamp_value/1000 ELSE d.timestamp_value END)::double precision) AT TIME ZONE 'Africa/Lagos')::date=(now() AT TIME ZONE 'Africa/Lagos')::date) AS has_diagnosis_today,
   EXISTS(SELECT 1 FROM patient_daily_activity a WHERE a.patient_id=p.id AND a.activity_date=(now() AT TIME ZONE 'Africa/Lagos')::date) AS has_checkin_today,
   (now() AT TIME ZONE 'Africa/Lagos')::date::text AS activity_date
   FROM patients p WHERE p.id=$1`,[id.data]);
 const state=result.rows[0];if(!state)return res.status(404).json({error:'Patient not found'});
 return res.json({...state,requires_daily_record:state.patient_status==='outpatient'&&state.has_clinical_note_today&&!state.has_diagnosis_today&&!state.has_checkin_today});
});
router.post('/patients/:id/daily-checkin',authenticate,requireAnyPermission(['patients:visits:manage','patients:manage','clinical_notes:manage','patient_diagnoses:manage','checkout:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const client=await pool.connect();try{await client.query('BEGIN');const patient=await client.query<{id:string;patient_status:'inpatient'|'outpatient'|'emergency'}>('SELECT id,patient_status FROM patients WHERE id=$1 FOR SHARE',[id.data]);if(!patient.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}if(patient.rows[0].patient_status!=='outpatient'){await client.query('ROLLBACK');return res.status(409).json({error:'Daily check-in is only required for outpatients'})}
  const saved=await client.query<{id:string;activity_date:string;created_at:string}>(`INSERT INTO patient_daily_activity(patient_id,activity_type,reason,recorded_by) VALUES($1,'check_in','Check in',$2) ON CONFLICT(patient_id,activity_date) DO NOTHING RETURNING id,activity_date,created_at`,[id.data,req.actor!.id]);
  if(!saved.rows[0]){const existing=await client.query(`SELECT id,activity_date,created_at FROM patient_daily_activity WHERE patient_id=$1 AND activity_date=(now() AT TIME ZONE 'Africa/Lagos')::date`,[id.data]);await client.query('COMMIT');return res.json({activity:existing.rows[0],alreadyRecorded:true})}
  await client.query(`INSERT INTO patient_visits(patient_id,visit_type,card_period,card_fee_amount_ngn,recorded_by) VALUES($1,'returning',NULL,0,$2)`,[id.data,req.actor!.id]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.daily_checkin','patient',$2,$3)`,[req.actor!.id,id.data,JSON.stringify({activityId:saved.rows[0].id,reason:'Check in',activityDate:saved.rows[0].activity_date})]);
  await client.query('COMMIT');return res.status(201).json({activity:saved.rows[0],alreadyRecorded:false});
 }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release()}
});
router.get('/patients/:id/activity',authenticate,requireAnyPermission(['patient_activity:read','patient_charts:read','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const patient=await query('SELECT id FROM patients WHERE id=$1',[id.data]);if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});
 const result=await query(`SELECT e.id,e.event_type,e.target_type,e.target_id,e.details,e.created_at,s.full_name AS actor_name FROM audit_events e LEFT JOIN staff s ON s.id=e.actor_id WHERE (e.target_type='patient' AND e.target_id=$1::text) OR (e.target_type='drug_prescription' AND EXISTS(SELECT 1 FROM drug_prescriptions d WHERE d.id::text=e.target_id AND d.patient_id=$1::uuid)) OR (e.target_type='patient_consumable_request' AND EXISTS(SELECT 1 FROM patient_consumable_requests c WHERE c.id::text=e.target_id AND c.patient_id=$1::uuid)) OR (e.target_type='patient_utility_request' AND EXISTS(SELECT 1 FROM patient_utility_requests u WHERE u.id::text=e.target_id AND u.patient_id=$1::uuid)) OR (e.target_type='investigation_request' AND EXISTS(SELECT 1 FROM patient_investigation_requests r WHERE r.id::text=e.target_id AND r.patient_id=$1::uuid)) ORDER BY e.created_at DESC,e.id DESC LIMIT 500`,[id.data]);return res.json(result.rows);
});
router.post('/patients/:id/diagnoses',authenticate,requireAnyPermission(['patient_diagnoses:manage','patients:manage','clinical_notes:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientDiagnosisSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const result=await query(`INSERT INTO patient_diagnoses(patient_id,patient_mongo_id,name,confirmation_type,timestamp_value,staff_id,staff_reference,staff_name_snapshot)
   SELECT p.id,COALESCE(p.mongo_id,''),d.name,$3,(EXTRACT(EPOCH FROM clock_timestamp())*1000)::numeric,s.id,COALESCE(s.mongo_id::text,''),s.full_name
   FROM patients p JOIN staff s ON s.id=$2 JOIN diagnosis_catalog d ON lower(d.name)=lower($4) AND d.active=true WHERE p.id=$1
   RETURNING id,name,confirmation_type,timestamp_value::text AS timestamp_value,staff_name_snapshot AS staff_name`,[id.data,req.actor!.id,b.type,b.name]);
 if(!result.rows[0])return res.status(400).json({error:'Select a diagnosis from the catalogue'});const dailyActivity=await query<{id:string}>(`INSERT INTO patient_daily_activity(patient_id,activity_type,reason,recorded_by) VALUES($1,'diagnosis',$2,$3) ON CONFLICT(patient_id,activity_date) DO NOTHING RETURNING id`,[id.data,`Diagnosis: ${b.name}`,req.actor!.id]);if(dailyActivity.rows[0])await query(`INSERT INTO patient_visits(patient_id,visit_type,card_period,card_fee_amount_ngn,recorded_by) VALUES($1,'returning',NULL,0,$2)`,[id.data,req.actor!.id]);await audit(req.actor!.id,'patient.diagnosis_added','patient',id.data,{name:b.name,type:b.type,visitRecorded:Boolean(dailyActivity.rows[0])});return res.status(201).json(result.rows[0]);
});
router.patch('/patients/:id/vitals/:vitalId',authenticate,requireAnyPermission(['vitals:manage','patient_charts:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const vitalId=idSchema.safeParse(req.params.vitalId);const b=validate(patientVitalEditSchema,req.body,res);if(!id.success||!vitalId.success)return res.status(400).json({error:'Invalid patient vital record id'});if(!b)return;
 const result=await query(`UPDATE patient_vitals SET recorded_at_text=$3,blood_pressure=$4,pulse=$5,temperature=$6,height=$7,weight=$8,bmi=$9,spo=$10,oxygen=$11,respiratory=$12,rbs=$13,updated_at=now()
  WHERE id=$1 AND patient_id=$2 RETURNING id`,[vitalId.data,id.data,b.date,b.bloodPressure,b.pulse,b.temperature,b.height,b.weight,b.bmi,b.spo,b.oxygen,b.respiratory,b.rbs]);
 if(!result.rows[0])return res.status(404).json({error:'Patient vital record not found'});await audit(req.actor!.id,'patient.vital_updated','patient',id.data,{vitalId:vitalId.data});return res.json({ok:true});
});
router.get('/patients/:id/clinical-notes/draft',authenticate,requireAnyPermission(['clinical_notes:read','clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const result=await query('SELECT diagnosis,note_text,updated_at FROM patient_clinical_note_drafts WHERE patient_id=$1 AND doctor_staff_id=$2',[id.data,req.actor!.id]);return res.json(result.rows[0]??null);
});
router.put('/patients/:id/clinical-notes/draft',authenticate,requireAnyPermission(['clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientClinicalNoteDraftSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const result=await query(`INSERT INTO patient_clinical_note_drafts(patient_id,doctor_staff_id,diagnosis,note_text)
   SELECT p.id,$2,$3,$4 FROM patients p WHERE p.id=$1
   ON CONFLICT(patient_id,doctor_staff_id) DO UPDATE SET diagnosis=EXCLUDED.diagnosis,note_text=EXCLUDED.note_text,updated_at=now()
   RETURNING diagnosis,note_text,updated_at`,[id.data,req.actor!.id,b.diagnosis,b.note]);
 if(!result.rows[0])return res.status(404).json({error:'Patient not found'});return res.json(result.rows[0]);
});
router.delete('/patients/:id/clinical-notes/draft',authenticate,requireAnyPermission(['clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});await query('DELETE FROM patient_clinical_note_drafts WHERE patient_id=$1 AND doctor_staff_id=$2',[id.data,req.actor!.id]);return res.status(204).end();
});
router.post('/patients/:id/clinical-notes',authenticate,requireAnyPermission(['clinical_notes:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const b=validate(patientClinicalNoteSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid patient id'});if(!b)return;
 const client=await pool.connect();try{await client.query('BEGIN');const result=await client.query(`INSERT INTO patient_clinical_notes(patient_id,patient_mongo_id,doctor_staff_id,doctor_mongo_id,doctor_name_snapshot,note_at,diagnosis,note_text)
   SELECT p.id,COALESCE(p.mongo_id,''),s.id,COALESCE(s.mongo_id,''),s.full_name,now(),$3,$4 FROM patients p JOIN staff s ON s.id=$2 WHERE p.id=$1
   RETURNING id,note_at,diagnosis,note_text,doctor_mongo_id,doctor_name_snapshot AS doctor_name`,[id.data,req.actor!.id,b.diagnosis,b.note]);
  if(!result.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Patient or staff account not found'})}await client.query('DELETE FROM patient_clinical_note_drafts WHERE patient_id=$1 AND doctor_staff_id=$2',[id.data,req.actor!.id]);await client.query('COMMIT');await audit(req.actor!.id,'patient.clinical_note_added','patient',id.data,{diagnosis:b.diagnosis});return res.status(201).json(result.rows[0]);
 }catch(error){await client.query('ROLLBACK').catch(()=>undefined);throw error}finally{client.release()}
});
router.post('/patients',authenticate,requireAnyPermission(['patients:create','patients:manage']),async(req,res)=>{
 const b=validate(patientSchema,req.body,res);if(!b)return;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const config=await client.query<{morning_start:string;evening_start:string;morning_amount_ngn:string|null;evening_amount_ngn:string|null}>(`SELECT morning_start::text AS morning_start,evening_start::text AS evening_start,morning_amount_ngn,evening_amount_ngn FROM patient_card_billing_config WHERE singleton_id=1 FOR SHARE`);
  const settings=config.rows[0];if(!settings||settings.morning_amount_ngn===null||settings.evening_amount_ngn===null){await client.query('ROLLBACK');return res.status(409).json({error:'Super admin must configure both morning and evening patient card fees before registering a new patient'})}
  const period=await client.query<{card_period:'morning'|'evening'}>(`SELECT CASE
    WHEN $1::time < $2::time THEN CASE WHEN timezone('Africa/Lagos',now())::time >= $1::time AND timezone('Africa/Lagos',now())::time < $2::time THEN 'morning' ELSE 'evening' END
    ELSE CASE WHEN timezone('Africa/Lagos',now())::time >= $1::time OR timezone('Africa/Lagos',now())::time < $2::time THEN 'morning' ELSE 'evening' END
    END AS card_period`,[settings.morning_start,settings.evening_start]);
  const cardPeriod=period.rows[0]!.card_period;const amount=Number(cardPeriod==='morning'?settings.morning_amount_ngn:settings.evening_amount_ngn);
  const patient=await client.query(`INSERT INTO patients(patient_number,full_name,date_of_birth,age,age_type,sex,phone,address,religion,next_of_kin,next_of_kin_phone)
    VALUES(COALESCE(NULLIF($1,''),'REG-'||lpad(nextval('patient_number_seq')::text,6,'0')),$2,NULLIF($3,'')::date,$4,NULLIF($5,''),$6,$7,$8,$9,$10,$11) RETURNING *`,[b.patientNumber??'',b.fullName,b.dateOfBirth??'',b.age??null,b.ageType??'',b.sex,b.phone,b.address,b.religion,b.nextOfKin,b.nextOfKinPhone]);
  const visit=await client.query<{id:string}>(`INSERT INTO patient_visits(patient_id,visit_type,card_period,card_fee_amount_ngn,recorded_by) VALUES($1,'new',$2,$3,$4) RETURNING id`,[patient.rows[0]!.id,cardPeriod,amount,req.actor!.id]);
  const service=await client.query<{id:string}>(`SELECT id FROM billable_services WHERE name=$1 AND active=true`,[cardPeriod==='morning'?'Morning card':'Evening card']);
  if(!service.rows[0])throw new Error('Patient card billing services are not configured');
  const charge=await client.query(`INSERT INTO patient_charges(patient_id,service_id,visit_id,quantity,rate_ngn,amount_ngn,service_start,service_end,notes,recorded_by)
    VALUES($1,$2,$3,1,$4,$4,now(),now(),$5,$6) RETURNING id`,[patient.rows[0]!.id,service.rows[0].id,visit.rows[0]!.id,amount,`${cardPeriod} patient card fee`,req.actor!.id]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.registered','patient',$2,$3)`,[req.actor!.id,patient.rows[0]!.id,JSON.stringify({patientNumber:patient.rows[0]!.patient_number,visitId:visit.rows[0]!.id,cardPeriod,cardFeeNgn:amount,chargeId:charge.rows[0]!.id})]);
  await client.query('COMMIT');return res.status(201).json({patient:patient.rows[0],visitId:visit.rows[0]!.id,cardPeriod,cardFeeNgn:amount});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.post('/patients/family',authenticate,requireAnyPermission(['patients:create','patients:manage']),async(req,res)=>{
 const b=validate(familyPatientSchema,req.body,res);if(!b)return;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const result=await client.query<{morning_start:string;evening_start:string;family_morning_amount_ngn:string|null;family_evening_amount_ngn:string|null}>(`SELECT morning_start::text AS morning_start,evening_start::text AS evening_start,family_morning_amount_ngn,family_evening_amount_ngn FROM patient_card_billing_config WHERE singleton_id=1 FOR SHARE`);
  const settings=result.rows[0];if(!settings||settings.family_morning_amount_ngn===null||settings.family_evening_amount_ngn===null){await client.query('ROLLBACK');return res.status(409).json({error:'Super admin must configure both family morning and evening card fees before registering a family'})}
  const period=await client.query<{card_period:'morning'|'evening'}>(`SELECT CASE
    WHEN $1::time < $2::time THEN CASE WHEN timezone('Africa/Lagos',now())::time >= $1::time AND timezone('Africa/Lagos',now())::time < $2::time THEN 'morning' ELSE 'evening' END
    ELSE CASE WHEN timezone('Africa/Lagos',now())::time >= $1::time OR timezone('Africa/Lagos',now())::time < $2::time THEN 'morning' ELSE 'evening' END
    END AS card_period`,[settings.morning_start,settings.evening_start]);
  const cardPeriod=period.rows[0]!.card_period;const amount=Number(cardPeriod==='morning'?settings.family_morning_amount_ngn:settings.family_evening_amount_ngn);
  const patient=await client.query(`INSERT INTO patients(patient_number,full_name,date_of_birth,age,age_type,sex,phone,address,religion,next_of_kin,next_of_kin_phone,family_member_count,mongo_data)
    VALUES(COALESCE(NULLIF($1,''),'FAM-'||lpad(nextval('patient_number_seq')::text,6,'0')),$2,NULLIF($3,'')::date,$4,NULLIF($5,''),$6,$7,$8,$9,$10,$11,$12,$13::jsonb) RETURNING *`,
    [b.patientNumber??'',b.fullName,b.dateOfBirth??'',b.age??null,b.ageType??'',b.sex,b.phone,b.address,b.religion,b.nextOfKin,b.nextOfKinPhone,b.familyMemberCount,JSON.stringify({family:true,familyMemberCount:b.familyMemberCount})]);
  const visit=await client.query<{id:string}>(`INSERT INTO patient_visits(patient_id,visit_type,card_period,card_fee_amount_ngn,recorded_by) VALUES($1,'new',$2,$3,$4) RETURNING id`,[patient.rows[0]!.id,cardPeriod,amount,req.actor!.id]);
  const service=await client.query<{id:string}>(`SELECT id FROM billable_services WHERE name=$1 AND active=true`,[cardPeriod==='morning'?'Family morning card':'Family evening card']);
  if(!service.rows[0])throw new Error('Family card billing services are not configured');
  const charge=await client.query(`INSERT INTO patient_charges(patient_id,service_id,visit_id,quantity,rate_ngn,amount_ngn,service_start,service_end,notes,recorded_by)
    VALUES($1,$2,$3,1,$4,$4,now(),now(),$5,$6) RETURNING id`,[patient.rows[0]!.id,service.rows[0].id,visit.rows[0]!.id,amount,`${cardPeriod} family card fee for ${b.familyMemberCount} members`,req.actor!.id]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.family_registered','patient',$2,$3)`,[req.actor!.id,patient.rows[0]!.id,JSON.stringify({patientNumber:patient.rows[0]!.patient_number,visitId:visit.rows[0]!.id,cardPeriod,cardFeeNgn:amount,familyMemberCount:b.familyMemberCount,chargeId:charge.rows[0]!.id})]);
  await client.query('COMMIT');return res.status(201).json({patient:patient.rows[0],visitId:visit.rows[0]!.id,cardPeriod,cardFeeNgn:amount});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.post('/patients/antenatal',authenticate,requireAnyPermission(['patients:create','patients:manage']),async(req,res)=>{
 const b=validate(antenatalPatientSchema,req.body,res);if(!b)return;
 const client=await pool.connect();try{await client.query('BEGIN');
  const sourceData={subscribe:b.subscribe,center:b.center,specialPoints:b.specialPoints,sect:b.sect,tribe:b.tribe,spousePhone:b.spousePhone,nextOfKinAddress:b.nextOfKinAddress,dateOfBooking:b.dateOfBooking,occupation:b.occupation,educationLevel:b.educationLevel,maritalStatus:b.maritalStatus,ageAtMarriage:b.ageAtMarriage,LMP:b.LMP,eddByUss:b.eddByUss,eddDate:b.eddDate,AverageMonthlyFamilyIncome:b.averageMonthlyFamilyIncome,PreviousePregnancies:b.PreviousePregnancies,NoOfLivingChildren:b.NoOfLivingChildren,NumberOfOperations:b.NumberOfOperations};
  const patient=await client.query(`INSERT INTO patients(patient_number,full_name,date_of_birth,age,age_type,sex,phone,address,religion,next_of_kin,next_of_kin_phone,mongo_data) VALUES(COALESCE(NULLIF($1,''),'ANT-'||lpad(nextval('patient_number_seq')::text,6,'0')),$2,NULLIF($3,'')::date,$4,NULLIF($5,''),$6,$7,$8,$9,$10,$11,$12::jsonb) RETURNING *`,[b.patientNumber??'',b.fullName,b.dateOfBirth??'',b.age??null,b.ageType??'',b.sex,b.phone,b.address,b.religion,b.nextOfKin,b.nextOfKinPhone,JSON.stringify(sourceData)]);
  await client.query(`INSERT INTO antenatal_profiles(patient_id,subscription,center,special_points,sect,tribe,spouse_phone,next_of_kin_address,date_of_booking,occupation,education_level,marital_status,age_at_marriage,lmp,edd_by_uss,edd_date,average_monthly_family_income,previous_pregnancies,no_of_living_children,number_of_operations,source_data) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb)`,[patient.rows[0]!.id,b.subscribe,b.center,b.specialPoints,b.sect,b.tribe,b.spousePhone,b.nextOfKinAddress,b.dateOfBooking,b.occupation,b.educationLevel,b.maritalStatus,b.ageAtMarriage,b.LMP,b.eddByUss,b.eddDate,b.averageMonthlyFamilyIncome,b.PreviousePregnancies,b.NoOfLivingChildren,b.NumberOfOperations,JSON.stringify(sourceData)]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.antenatal_registered','patient',$2,$3)`,[req.actor!.id,patient.rows[0]!.id,JSON.stringify({patientNumber:patient.rows[0]!.patient_number,subscription:b.subscribe})]);await client.query('COMMIT');return res.status(201).json({patient:patient.rows[0]});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.post('/patients/:id/visits/returning',authenticate,requireAnyPermission(['patients:visits:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const client=await pool.connect();try{await client.query('BEGIN');const patient=await client.query('SELECT id FROM patients WHERE id=$1 FOR UPDATE',[id.data]);if(!patient.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}
  const visit=await client.query(`INSERT INTO patient_visits(patient_id,visit_type,card_period,card_fee_amount_ngn,recorded_by) VALUES($1,'returning',NULL,0,$2) RETURNING id,created_at`,[id.data,req.actor!.id]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'patient.returning_noted','patient',$2,$3)`,[req.actor!.id,id.data,JSON.stringify({visitId:visit.rows[0]!.id,billed:false})]);await client.query('COMMIT');return res.status(201).json({visit:visit.rows[0],billed:false});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.get('/patients/:id/charges',authenticate,requireAnyPermission(['patients:billing:read','patients:billing:manage','patients:manage','checkout:read','checkout:manage','finance:transactions:read']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const [patient,charges,services,visits,diagnosisVisits,investigationOrders,debtors]=await Promise.all([query('SELECT * FROM patients WHERE id=$1',[id.data]),query(`SELECT c.*,s.name AS service_name,s.billing_unit,pay.payment_method,pay.reference,pay.paid_at FROM patient_charges c JOIN billable_services s ON s.id=c.service_id LEFT JOIN patient_charge_payments pay ON pay.charge_id=c.id WHERE c.patient_id=$1 ORDER BY c.created_at DESC`,[id.data]),query('SELECT * FROM billable_services WHERE active=true ORDER BY name'),query(`SELECT v.*,s.full_name AS recorded_by FROM patient_visits v LEFT JOIN staff s ON s.id=v.recorded_by WHERE v.patient_id=$1 ORDER BY v.created_at DESC LIMIT 100`,[id.data]),query(`SELECT ((SELECT count(*) FROM patient_diagnoses d JOIN patients p ON p.id=$1 WHERE (p.mongo_id IS NOT NULL AND d.patient_mongo_id=p.mongo_id) OR (p.mongo_id IS NULL AND d.patient_id=p.id))+(SELECT count(*) FROM patient_daily_activity a WHERE a.patient_id=$1 AND a.activity_type='check_in'))::int AS count`,[id.data]),query(`SELECT o.id,o.patient_id,o.billing_patient_id,o.payment_status,o.created_at,o.patient_id<>o.billing_patient_id AS family_billed,
  p.full_name AS patient_name,b.full_name AS billing_name,COALESCE(pay.amount_ngn,0)::text AS amount_ngn,pay.payment_method,pay.reference,
  COALESCE(json_agg(r.item_name ORDER BY r.item_name) FILTER(WHERE r.id IS NOT NULL),'[]'::json) AS item_names
  FROM investigation_orders o JOIN patients p ON p.id=o.patient_id JOIN patients b ON b.id=o.billing_patient_id LEFT JOIN investigation_payments pay ON pay.order_id=o.id LEFT JOIN patient_investigation_requests r ON r.order_id=o.id
  WHERE o.patient_id=$1 OR o.billing_patient_id=$1 GROUP BY o.id,p.id,b.id,pay.id ORDER BY o.created_at DESC`,[id.data]),query(`SELECT d.id,d.bill_type,d.bill_id,d.patient_id,d.billing_patient_id,d.amount_ngn,d.status,d.created_at,d.paid_at,d.payment_method,d.payment_reference,COALESCE(p.full_name,b.full_name,'Patient') AS patient_name,paid_by.full_name AS paid_by_name,
  CASE d.bill_type
   WHEN 'investigation' THEN COALESCE((SELECT string_agg(concat_ws(' · ',r.item_name,NULLIF(r.item_description,'')), '; ' ORDER BY r.item_name) FROM patient_investigation_requests r WHERE r.order_id::text=d.bill_id::text),'Laboratory / scan bill')
   WHEN 'medication' THEN COALESCE((SELECT concat_ws(' · ',concat_ws(' ',dc.name,NULLIF(dc.strength,'')),'Qty '||dp.prescribed_quantity||' '||dp.prescribed_unit,NULLIF(dp.dose,''),NULLIF(dp.frequency,''),NULLIF(dp.duration,'')) FROM drug_prescriptions dp JOIN drug_catalog dc ON dc.id=dp.drug_id WHERE dp.id::text=d.bill_id::text),'Medication bill')
   WHEN 'consumable' THEN COALESCE((SELECT concat_ws(' · ',cc.name,'Qty '||cr.quantity||' '||cr.unit_name,NULLIF(cr.notes,'')) FROM patient_consumable_requests cr JOIN consumable_catalog cc ON cc.id=cr.consumable_id WHERE cr.id::text=d.bill_id::text),'Consumable bill')
   WHEN 'utility' THEN COALESCE((SELECT concat_ws(' · ',uc.name,'Qty '||ur.quantity||' '||uc.base_unit,NULLIF(ur.notes,'')) FROM patient_utility_requests ur JOIN utility_catalog uc ON uc.id=ur.utility_id WHERE ur.id::text=d.bill_id::text),'Utility bill')
   ELSE COALESCE((SELECT concat_ws(' · ',svc.name,'Qty '||ch.quantity||' '||svc.billing_unit,NULLIF(ch.notes,'')) FROM patient_charges ch JOIN billable_services svc ON svc.id=ch.service_id WHERE ch.id::text=d.bill_id::text),'Service bill')
  END AS bill_details
  FROM checkout_debtor_bills d LEFT JOIN patients p ON p.id=d.patient_id LEFT JOIN patients b ON b.id=d.billing_patient_id LEFT JOIN staff paid_by ON paid_by.id=d.paid_by WHERE d.patient_id=$1 OR d.billing_patient_id=$1 ORDER BY COALESCE(d.paid_at,d.created_at) DESC`,[id.data])]);
 if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});return res.json({patient:patient.rows[0],charges:charges.rows,services:services.rows,visits:visits.rows,diagnosisVisitCount:diagnosisVisits.rows[0]?.count??0,investigationOrders:investigationOrders.rows,debtorBills:debtors.rows});
});
router.post('/patients/:id/charges',authenticate,requireAnyPermission(['patients:billing:manage','patients:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const b=validate(chargeSchema.omit({patientId:true}),{...req.body,patientId:id.data},res);if(!b)return;
 const selectedService=await query('SELECT name FROM billable_services WHERE id=$1 AND active=true',[b.serviceId]);
 if(!selectedService.rows[0])return res.status(404).json({error:'Billable service not found'});
 if(['Morning card','Evening card'].includes(selectedService.rows[0].name))return res.status(409).json({error:'Morning and evening card fees are charged only for new patient registration'});
 const r=await query(`INSERT INTO patient_charges(patient_id,service_id,quantity,rate_ngn,amount_ngn,service_start,service_end,notes,recorded_by)
 SELECT $1,s.id,$2,s.rate_ngn,round($2*s.rate_ngn,2),$3::timestamptz,$4::timestamptz,$5,$6 FROM billable_services s WHERE s.id=$7 AND s.active=true RETURNING *`,[id.data,b.quantity,b.serviceStart??null,b.serviceEnd??null,b.notes,req.actor!.id,b.serviceId]);
 if(!r.rows[0])return res.status(404).json({error:'Billable service not found'});await audit(req.actor!.id,'patient.charge_added','patient',id.data,{serviceId:b.serviceId,quantity:b.quantity,amount:r.rows[0].amount_ngn});return res.status(201).json(r.rows[0]);
});
router.get('/billable-services',authenticate,requireAnyPermission(['services:read','services:manage','patients:billing:read','patients:billing:manage','patients:manage','checkout:read','checkout:manage']),async(_req,res)=>res.json((await query('SELECT * FROM billable_services WHERE active=true ORDER BY name')).rows));
function parsedLegacyBillingValue(raw:unknown):unknown{if(typeof raw!=='string')return raw;try{return JSON.parse(raw)}catch{return raw}}
function legacyBillTotal(raw:unknown):number|null{const payload=parsedLegacyBillingValue(raw);const amount=(value:unknown)=>value===null||value===undefined||value===''?null:(Number.isFinite(Number(value))?Number(value):null);const pick=(row:Record<string,unknown>)=>{for(const key of ['totalPrice','actualPrice','actual_price','total_price_ngn','lineTotal','line_total','total','amount','price']){const value=amount(row[key]);if(value!==null)return value}return null};if(Array.isArray(payload)){const values=payload.flatMap(item=>{if(!item||typeof item!=='object')return[];const row=item as Record<string,unknown>;const own=pick(row);if(own!==null)return[own];return ['items','services','drugs','medications','consumables','utilities','tests','scans','lab'].flatMap(key=>Array.isArray(row[key])?(row[key] as unknown[]).flatMap(child=>child&&typeof child==='object'?(pick(child as Record<string,unknown>)??[]):[]):[])});return values.length?values.reduce((sum,value)=>sum+value,0):null}if(payload&&typeof payload==='object'){const row=payload as Record<string,unknown>;const own=pick(row);if(own!==null)return own;for(const key of ['items','services','drugs','medications','consumables','utilities','tests','scans','lab'])if(Array.isArray(row[key]))return legacyBillTotal(row[key])}return null}
function legacyCheckoutItems(raw:unknown,instruction:string):{id:string;name:string;category:string;quantity:string;amount:string;details:string}[]{const payload=parsedLegacyBillingValue(raw);const rows:unknown[]=[];const collect=(value:unknown)=>{if(Array.isArray(value)){for(const item of value)collect(item);return}if(!value||typeof value!=='object')return;const row=value as Record<string,unknown>;if(['name','itemName','item_name','drugName','testname','service','item','description'].some(key=>row[key]!==undefined)){rows.push(row);return}for(const key of ['items','services','drugs','drug','medications','medicine','consumables','consumable','utilities','utility','tests','test','scans','scan','lab'])if(row[key]!==undefined)collect(row[key])};collect(payload);return rows.map((item,index)=>{const row=item as Record<string,unknown>;const name=String(row.name??row.itemName??row.item_name??row.drugName??row.testname??row.service??row.item??row.description??'').trim();const quantity=row.quantity??row.qty??row.count??1;const amount=row.totalPrice??row.actualPrice??row.actual_price??row.total_price_ngn??row.lineTotal??row.line_total??row.amount??row.price??0;const details=[row.dosage?`Dosage ${String(row.dosage)}`:'',row.time?`Every ${String(row.time)}`:'',row.days?`${String(row.days)} days`:'',row.unit?String(row.unit):''].filter(Boolean).join(' · ');return{id:String(row.id??row._id??index),name:name||String(instruction||'Imported bill item').trim(),category:String(row.category??row.type??row.serviceType??'Imported bill'),quantity:String(quantity),amount:String(amount),details}})}
router.get('/legacy-billing',authenticate,requireAnyPermission(['finance:transactions:read','finance:read']),async(req,res)=>{const q=String(req.query.q??'').trim().slice(0,120);const status=String(req.query.status??'').trim().toUpperCase();const type=String(req.query.type??'').trim();const page=Math.max(1,Number(req.query.page)||1);const limit=Math.min(100,Math.max(1,Number(req.query.limit)||25));const params=[q,status,type,limit,(page-1)*limit];const [bills,expenses,counts]=await Promise.all([query(`SELECT b.mongo_id,b.bill_type,b.status,b.patient_type,b.patient_mongo_id,b.bill_date,b.payment_status,b.payment_mode,b.instruction,b.financials,b.services,COALESCE(p.full_name,b.source_document->>'name','Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id) AS card_number FROM legacy_bills b LEFT JOIN patients p ON p.id=b.patient_id WHERE ($1='' OR b.patient_mongo_id ILIKE '%'||$1||'%' OR COALESCE(p.full_name,'') ILIKE '%'||$1||'%' OR b.mongo_id ILIKE '%'||$1||'%') AND ($2='' OR upper(b.status)=$2) AND ($3='' OR lower(b.bill_type)=lower($3)) ORDER BY b.bill_date DESC NULLS LAST,b.mongo_id DESC LIMIT $4 OFFSET $5`,params),query(`SELECT mongo_id,expense_date,name,receiver,amount_ngn,purpose,staff_mongo_id,catalog FROM legacy_expenses WHERE ($1='' OR name ILIKE '%'||$1||'%' OR purpose ILIKE '%'||$1||'%' OR mongo_id ILIKE '%'||$1||'%') ORDER BY expense_date DESC NULLS LAST,mongo_id DESC LIMIT $2 OFFSET $3`,[q,limit,(page-1)*limit]),query(`SELECT (SELECT count(*)::int FROM legacy_bills b LEFT JOIN patients p ON p.id=b.patient_id WHERE ($1='' OR b.patient_mongo_id ILIKE '%'||$1||'%' OR COALESCE(p.full_name,'') ILIKE '%'||$1||'%' OR b.mongo_id ILIKE '%'||$1||'%') AND ($2='' OR upper(b.status)=$2) AND ($3='' OR lower(b.bill_type)=lower($3))) AS bills,(SELECT count(*)::int FROM legacy_expenses WHERE ($1='' OR name ILIKE '%'||$1||'%' OR purpose ILIKE '%'||$1||'%' OR mongo_id ILIKE '%'||$1||'%')) AS expenses`,[q,status,type])]);return res.json({bills:bills.rows.map(row=>({...row,amount_ngn:legacyBillTotal(row.services)})),expenses:expenses.rows,totalBills:counts.rows[0]?.bills??0,totalExpenses:counts.rows[0]?.expenses??0,page,limit})});
router.get('/legacy-billing/available-years',authenticate,requireAnyPermission(['finance:transactions:read','finance:read']),async(_req,res)=>{
 const result=await query<{year:number}>(`SELECT DISTINCT EXTRACT(YEAR FROM date_value)::int AS year FROM (
  SELECT COALESCE(paid_at,bill_date) AS date_value FROM legacy_bills
  UNION ALL SELECT expense_date AS date_value FROM legacy_expenses
  UNION ALL SELECT expense_date::timestamp AS date_value FROM staff_expenses WHERE deleted_at IS NULL
  UNION ALL SELECT paid_at AS date_value FROM drug_prescription_payments
  UNION ALL SELECT paid_at AS date_value FROM investigation_payments
  UNION ALL SELECT paid_at AS date_value FROM patient_charge_payments
  UNION ALL SELECT prescribed_at AS date_value FROM drug_prescriptions WHERE payment_status IN ('awaiting_payment','paid')
  UNION ALL SELECT created_at AS date_value FROM investigation_orders WHERE payment_status IN ('unpaid','paid')
  UNION ALL SELECT created_at AS date_value FROM patient_charges WHERE payment_status IN ('unpaid','paid')
 ) available_dates WHERE date_value IS NOT NULL ORDER BY year DESC`);
 return res.json(result.rows.map(row=>Number(row.year)));
});
router.get('/legacy-billing/audit',authenticate,requireAnyPermission(['finance:transactions:read','finance:read']),async(req,res)=>{
 const period=String(req.query.period??'all');if(!['all','daily','weekly','monthly','yearly'].includes(period))return res.status(400).json({error:'Period must be all, daily, weekly, monthly, or yearly'});
 const dateValue=String(req.query.date??'').trim();if(dateValue&&(!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)||!Number.isFinite(new Date(dateValue+'T00:00:00Z').getTime())))return res.status(400).json({error:'Date must be a valid YYYY-MM-DD date'});
 const weeksAgo=Math.min(520,Math.max(0,Number(req.query.weeksAgo)||0));const month=Math.min(12,Math.max(1,Number(req.query.month)||new Date().getMonth()+1));const year=Math.min(2200,Math.max(1900,Number(req.query.year)||new Date().getFullYear()));
 const range=await query<{start:string;end:string}>(`SELECT CASE WHEN $1='all' THEN COALESCE((SELECT min(date_value) FROM (SELECT COALESCE(paid_at,bill_date) AS date_value FROM legacy_bills UNION ALL SELECT expense_date AS date_value FROM legacy_expenses UNION ALL SELECT expense_date::timestamp AS date_value FROM staff_expenses WHERE deleted_at IS NULL UNION ALL SELECT paid_at AS date_value FROM drug_prescription_payments UNION ALL SELECT paid_at AS date_value FROM investigation_payments UNION ALL SELECT paid_at AS date_value FROM patient_charge_payments UNION ALL SELECT prescribed_at AS date_value FROM drug_prescriptions WHERE payment_status IN ('awaiting_payment','paid') UNION ALL SELECT created_at AS date_value FROM investigation_orders WHERE payment_status IN ('unpaid','paid') UNION ALL SELECT created_at AS date_value FROM patient_charges WHERE payment_status IN ('unpaid','paid')) all_dates),date_trunc('year',current_date)::timestamp) WHEN $1='daily' THEN date_trunc('day',COALESCE($2::date,current_date)::timestamp) WHEN $1='weekly' THEN date_trunc('week',(current_date-($3::int*7))::timestamp) WHEN $1='monthly' THEN make_date($5::int,$4::int,1)::timestamp ELSE make_date($5::int,1,1)::timestamp END AS start,CASE WHEN $1='all' THEN COALESCE((SELECT max(date_value)+interval '1 day' FROM (SELECT COALESCE(paid_at,bill_date) AS date_value FROM legacy_bills UNION ALL SELECT expense_date AS date_value FROM legacy_expenses UNION ALL SELECT expense_date::timestamp AS date_value FROM staff_expenses WHERE deleted_at IS NULL UNION ALL SELECT paid_at AS date_value FROM drug_prescription_payments UNION ALL SELECT paid_at AS date_value FROM investigation_payments UNION ALL SELECT paid_at AS date_value FROM patient_charge_payments UNION ALL SELECT prescribed_at AS date_value FROM drug_prescriptions WHERE payment_status IN ('awaiting_payment','paid') UNION ALL SELECT created_at AS date_value FROM investigation_orders WHERE payment_status IN ('unpaid','paid') UNION ALL SELECT created_at AS date_value FROM patient_charges WHERE payment_status IN ('unpaid','paid')) all_dates),current_date::timestamp+interval '1 day') WHEN $1='daily' THEN date_trunc('day',COALESCE($2::date,current_date)::timestamp)+interval '1 day' WHEN $1='weekly' THEN date_trunc('week',(current_date-($3::int*7))::timestamp)+interval '1 week' WHEN $1='monthly' THEN make_date($5::int,$4::int,1)::timestamp+interval '1 month' ELSE make_date($5::int,1,1)::timestamp+interval '1 year' END AS end`,[period,dateValue||null,weeksAgo,month,year]);
 const startAt=range.rows[0]!.start,endAt=range.rows[0]!.end;const [billRows,expenseRows]=await Promise.all([query(`SELECT b.mongo_id,b.bill_type,b.status,b.patient_type,b.patient_mongo_id,b.bill_date,b.paid_at,b.payment_status,b.payment_mode,b.instruction,b.services,COALESCE(p.full_name,b.source_document->>'name','Unlinked patient') AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id) AS card_number,COALESCE(NULLIF(st.full_name,''),NULLIF(b.source_document->>'staff',''),NULLIF(b.source_document->>'staffID',''),NULLIF(b.source_document->>'doctorID',''),NULLIF(b.source_document->>'nurseID',''),NULLIF(b.source_document->>'cashier',''),'Unassigned') AS staff_name,COALESCE(st.mongo_id,b.source_document->>'staff',b.source_document->>'staffID',b.source_document->>'doctorID',b.source_document->>'nurseID',b.source_document->>'cashier') AS staff_reference,COALESCE((SELECT json_agg(json_build_object('name',NULLIF(i.name,''),'itemId',i.item_id,'serviceType',i.service_type,'sourceType',i.source_type,'quantity',i.quantity,'price',i.unit_price_ngn,'totalPrice',i.total_price_ngn) ORDER BY i.imported_at,i.mongo_id) FROM legacy_bill_items i WHERE i.bill_mongo_id=b.mongo_id),'[]'::json) AS imported_items FROM legacy_bills b LEFT JOIN patients p ON p.id=b.patient_id LEFT JOIN LATERAL (SELECT s.full_name,s.mongo_id FROM staff s WHERE s.mongo_id IN (b.source_document->>'staff',b.source_document->>'staffID',b.source_document->>'doctorID',b.source_document->>'nurseID',b.source_document->>'cashier') OR s.id::text IN (b.source_document->>'staff',b.source_document->>'staffID',b.source_document->>'doctorID',b.source_document->>'nurseID',b.source_document->>'cashier') OR s.full_name IN (b.source_document->>'staff',b.source_document->>'staffID',b.source_document->>'doctorID',b.source_document->>'nurseID',b.source_document->>'cashier') ORDER BY CASE WHEN s.mongo_id IN (b.source_document->>'staff',b.source_document->>'staffID',b.source_document->>'doctorID',b.source_document->>'nurseID',b.source_document->>'cashier') THEN 0 ELSE 1 END LIMIT 1) st ON true WHERE ((upper(b.status)='PAID' AND COALESCE(b.paid_at,b.bill_date)>=$1 AND COALESCE(b.paid_at,b.bill_date)<$2) OR (upper(b.status)<>'PAID' AND b.bill_date>=$1 AND b.bill_date<$2)) ORDER BY COALESCE(b.paid_at,b.bill_date),b.mongo_id`,[startAt,endAt]),query(`SELECT e.mongo_id,e.expense_date,e.name,e.receiver,e.amount_ngn,e.purpose,e.staff_mongo_id,COALESCE(NULLIF(st.full_name,''),NULLIF(e.staff_mongo_id,''),'Unassigned') AS staff_name,e.catalog FROM legacy_expenses e LEFT JOIN staff st ON st.mongo_id=e.staff_mongo_id OR st.id::text=e.staff_mongo_id WHERE e.expense_date >= $1 AND e.expense_date < $2 ORDER BY e.expense_date,e.mongo_id`,[startAt,endAt])]);
 const nativeBillRows=await query(`WITH medication_payments AS (SELECT prescription_id,sum(amount_ngn) AS amount_ngn,max(paid_at) AS paid_at,max(payment_method) AS payment_method,(array_agg(received_by ORDER BY paid_at DESC))[1] AS received_by FROM drug_prescription_payments GROUP BY prescription_id), investigation_payment_totals AS (SELECT order_id,sum(amount_ngn) AS amount_ngn,max(paid_at) AS paid_at,max(payment_method) AS payment_method,(array_agg(received_by ORDER BY paid_at DESC))[1] AS received_by FROM investigation_payments GROUP BY order_id), charge_payment_totals AS (SELECT charge_id,sum(amount_ngn) AS amount_ngn,max(paid_at) AS paid_at,max(payment_method) AS payment_method,(array_agg(received_by ORDER BY paid_at DESC))[1] AS received_by FROM patient_charge_payments GROUP BY charge_id) SELECT 'PG-MED-'||dp.id::text AS mongo_id,'Medication'::text AS bill_type,CASE WHEN dp.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END AS status,dp.patient_status_at_prescription AS patient_type,p.mongo_id AS patient_mongo_id,p.full_name AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,p.mongo_id) AS card_number,COALESCE(mp.paid_at,dp.prescribed_at) AS bill_date,mp.paid_at,CASE WHEN dp.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END AS payment_status,mp.payment_method AS payment_mode,COALESCE(dp.instruction,'') AS instruction,'{}'::jsonb AS financials,jsonb_build_object('items',jsonb_build_array(jsonb_build_object('name',concat_ws(' ',d.name,NULLIF(d.strength,'')),'quantity',dp.prescribed_quantity,'price',COALESCE(mp.amount_ngn,dp.bill_amount_ngn),'totalPrice',COALESCE(mp.amount_ngn,dp.bill_amount_ngn),'details',concat_ws(' · ',dp.dose,dp.frequency,dp.duration)))) AS services,COALESCE(mp.amount_ngn,dp.bill_amount_ngn,0)::numeric AS amount_ngn,COALESCE(receiver.full_name,prescriber.full_name,'Unassigned') AS staff_name,COALESCE(receiver.mongo_id,prescriber.mongo_id,mp.received_by::text,dp.prescribed_by::text) AS staff_reference FROM drug_prescriptions dp JOIN patients p ON p.id=dp.patient_id JOIN drug_catalog d ON d.id=dp.drug_id LEFT JOIN medication_payments mp ON mp.prescription_id=dp.id LEFT JOIN staff receiver ON receiver.id=mp.received_by LEFT JOIN staff prescriber ON prescriber.id=dp.prescribed_by WHERE dp.payment_status IN ('paid','awaiting_payment') AND COALESCE(mp.paid_at,dp.prescribed_at)>=$1 AND COALESCE(mp.paid_at,dp.prescribed_at)<$2 UNION ALL SELECT 'PG-LAB-'||o.id::text,'Laboratory / scan',CASE WHEN o.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END,p.patient_status,p.mongo_id,p.full_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,p.mongo_id),COALESCE(ip.paid_at,o.created_at),ip.paid_at,CASE WHEN o.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END,ip.payment_method,'','{}'::jsonb,jsonb_build_object('items',COALESCE((SELECT jsonb_agg(jsonb_build_object('name',r.item_name,'quantity',1,'price',r.price_ngn,'totalPrice',r.price_ngn,'details',r.item_description) ORDER BY r.item_name) FROM patient_investigation_requests r WHERE r.order_id=o.id),'[]'::jsonb)),COALESCE(ip.amount_ngn,(SELECT sum(r.price_ngn) FROM patient_investigation_requests r WHERE r.order_id=o.id),0)::numeric,COALESCE(receiver.full_name,creator.full_name,'Unassigned'),COALESCE(receiver.mongo_id,creator.mongo_id,ip.received_by::text,o.created_by::text) FROM investigation_orders o JOIN patients p ON p.id=o.patient_id LEFT JOIN investigation_payment_totals ip ON ip.order_id=o.id LEFT JOIN staff receiver ON receiver.id=ip.received_by LEFT JOIN staff creator ON creator.id=o.created_by WHERE o.payment_status IN ('paid','unpaid') AND COALESCE(ip.paid_at,o.created_at)>=$1 AND COALESCE(ip.paid_at,o.created_at)<$2 UNION ALL SELECT 'PG-SVC-'||c.id::text,svc.name,CASE WHEN c.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END,p.patient_status,p.mongo_id,p.full_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,p.mongo_id),COALESCE(cp.paid_at,c.created_at),cp.paid_at,CASE WHEN c.payment_status='paid' THEN 'PAID' ELSE 'PENDING' END,cp.payment_method,COALESCE(c.notes,''),'{}'::jsonb,jsonb_build_object('items',jsonb_build_array(jsonb_build_object('name',svc.name,'quantity',c.quantity,'price',COALESCE(cp.amount_ngn,c.amount_ngn),'totalPrice',COALESCE(cp.amount_ngn,c.amount_ngn),'details',c.notes))),COALESCE(cp.amount_ngn,c.amount_ngn,0)::numeric,COALESCE(receiver.full_name,recorder.full_name,'Unassigned'),COALESCE(receiver.mongo_id,recorder.mongo_id,cp.received_by::text,c.recorded_by::text) FROM patient_charges c JOIN patients p ON p.id=c.patient_id JOIN billable_services svc ON svc.id=c.service_id LEFT JOIN charge_payment_totals cp ON cp.charge_id=c.id LEFT JOIN staff receiver ON receiver.id=cp.received_by LEFT JOIN staff recorder ON recorder.id=c.recorded_by WHERE c.payment_status IN ('paid','unpaid') AND COALESCE(cp.paid_at,c.created_at)>=$1 AND COALESCE(cp.paid_at,c.created_at)<$2`,[startAt,endAt]);
  const rawBills:(Record<string,any>&{amount_ngn:number|null})[]=[...billRows.rows.map((row:Record<string,any>)=>({...row,amount_ngn:legacyBillTotal(row.services)??legacyBillTotal(row.imported_items)})),...nativeBillRows.rows.map((row:Record<string,any>)=>({...row,amount_ngn:Number(row.amount_ngn??0)}))];const archiveRows=rawBills.length?await query('SELECT record_ref,reason,deleted_by,deleted_at FROM transaction_bill_deletions WHERE record_ref=ANY($1::text[])',[rawBills.map(row=>String(row.mongo_id))]):{rows:[] as Record<string,any>[]};const archived=new Map(archiveRows.rows.map((row:Record<string,any>)=>[String(row.record_ref),row]));const bills:Record<string,any>[]=rawBills.map(row=>{const deletion=archived.get(String(row.mongo_id));return {...row,is_deleted:!!deletion,deleted_reason:deletion?.reason??null,deleted_by:deletion?.deleted_by??null,deleted_at:deletion?.deleted_at??null}});const staffExpenseRows=await query(`SELECT e.id::text AS mongo_id,e.expense_date::timestamptz AS expense_date,e.category AS name,NULL::text AS receiver,e.amount_ngn,e.description AS purpose,s.mongo_id AS staff_mongo_id,s.full_name AS staff_name,NULL::text AS catalog FROM staff_expenses e LEFT JOIN staff s ON s.id=e.staff_id WHERE e.deleted_at IS NULL AND e.source_legacy_expense_id IS NULL AND e.expense_date >= $1::date AND e.expense_date < $2::date`,[startAt,endAt]);const expenses=[...expenseRows.rows,...staffExpenseRows.rows];const paidStatuses=new Set(['PAID']);const outstandingStatuses=new Set(['PENDING','AWAITING','APPROVE','DEBTORS']);const excludedStatuses=new Set(['DISAPPROVE','DISAPPROVED','CANCELLED','CANCELED','VOID','REFUNDED']);const isPaid=(row:Record<string,any>)=>paidStatuses.has(String(row.status??'').toUpperCase())||String(row.payment_status??'').toUpperCase()==='PAID';const isOutstanding=(row:Record<string,any>)=>!isPaid(row)&&outstandingStatuses.has(String(row.status??'').toUpperCase());const eligible=bills.filter(row=>!row.is_deleted&&!excludedStatuses.has(String(row.status??'').toUpperCase()));const paid=eligible.filter(isPaid);const outstanding=eligible.filter(isOutstanding);const sum=(rows:Record<string,any>[])=>rows.reduce((total,row)=>total+(row.amount_ngn===null?0:Number(row.amount_ngn)),0);const billedTotal=sum([...paid,...outstanding]);const paidTotal=sum(paid);const outstandingTotal=sum(outstanding);const expenseTotal=expenses.reduce((total,row)=>total+Number(row.amount_ngn??0),0);
 return res.json({period,start:startAt,end:endAt,bills,expenses,summary:{billCount:eligible.length,expenseCount:expenses.length,billTotalNgn:billedTotal,paidBillTotalNgn:paidTotal,outstandingBillTotalNgn:outstandingTotal,expenseTotalNgn:expenseTotal,paidLessExpensesNgn:paidTotal-expenseTotal,billsWithoutAmount:eligible.filter(row=>row.amount_ngn===null).length}})
});
router.post('/legacy-billing/audit-bills/:recordRef/delete',authenticate,requireAnyPermission(['finance:transactions:delete','finance:manage']),async(req,res)=>{
 const recordRef=String(req.params.recordRef??'');if(recordRef.length>120||!(/^[a-f0-9]{24}$/i.test(recordRef)||/^PG-(MED|LAB|SVC)-[a-f0-9-]{36}$/i.test(recordRef)))return res.status(400).json({error:'Invalid bill reference'});
 const body=validate(z.object({reason:z.string().trim().min(1).max(1000)}),req.body,res);if(!body)return;
 const exists=recordRef.startsWith('PG-MED-')?await query('SELECT 1 FROM drug_prescriptions WHERE id=$1',[recordRef.slice(7)]):recordRef.startsWith('PG-LAB-')?await query('SELECT 1 FROM investigation_orders WHERE id=$1',[recordRef.slice(7)]):recordRef.startsWith('PG-SVC-')?await query('SELECT 1 FROM patient_charges WHERE id=$1',[recordRef.slice(7)]):await query('SELECT 1 FROM legacy_bills WHERE mongo_id=$1',[recordRef]);
 if(!exists.rows[0])return res.status(404).json({error:'Bill not found'});
 const saved=await query(`INSERT INTO transaction_bill_deletions(record_ref,reason,deleted_by) VALUES($1,$2,$3) ON CONFLICT(record_ref) DO NOTHING RETURNING record_ref,deleted_at`,[recordRef,body.reason,req.actor!.id]);
 if(!saved.rows[0])return res.status(409).json({error:'This bill is already deleted'});
 await audit(req.actor!.id,'finance.bill_soft_deleted','transaction_bill',recordRef,{reason:body.reason});return res.json({ok:true,deletedAt:saved.rows[0].deleted_at});
});
router.get('/patients/:id/legacy-bills',authenticate,requireAnyPermission(['patients:billing:read','patients:billing:manage','patients:manage','checkout:read','checkout:manage','finance:transactions:read']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const records=(await query(`SELECT b.mongo_id,b.bill_type,b.status,b.patient_type,b.patient_mongo_id,b.bill_date,b.paid_at,b.payment_status,b.payment_mode,b.instruction,b.financials,b.services,p.full_name AS patient_name,COALESCE(NULLIF(btrim(p.mongo_data->>'hop'),''),p.patient_number,b.patient_mongo_id) AS card_number FROM legacy_bills b JOIN patients p ON p.id=$1 AND (b.patient_id=p.id OR (b.patient_id IS NULL AND p.mongo_id=b.patient_mongo_id)) ORDER BY COALESCE(b.paid_at,b.bill_date) DESC NULLS LAST,b.mongo_id DESC`,[id.data])).rows;return res.json(records.map(row=>({...row,amount_ngn:legacyBillTotal(row.services)??legacyBillTotal(row.financials)})))});
router.post('/billable-services',authenticate,requireAnyPermission(['services:manage','patients:billing:manage','patients:manage']),async(req,res)=>{const b=validate(serviceSchema,req.body,res);if(!b)return;const r=await query('INSERT INTO billable_services(name,billing_unit,rate_ngn) VALUES($1,$2,$3) RETURNING *',[b.name,b.billingUnit,b.rateNgn]);return res.status(201).json(r.rows[0]);});

router.get('/admin/staff', authenticate, requirePermission('staff:read'), async (_req, res) => {
  const result = await query(
    `SELECT s.id, s.full_name AS "fullName", s.active,
       s.department, s.date_of_birth AS "dateOfBirth", s.phone_number AS "phoneNumber",
       s.email, s.state_of_origin AS "stateOfOrigin", s.lga, s.nationality,
       s.qualification, s.next_of_kin_name AS "nextOfKinName", s.next_of_kin_phone AS "nextOfKinPhone",
       s.job_title AS "jobTitle", s.mongo_id AS "mongoId",
       s.home_address AS "homeAddress", s.referee_guarantor AS "refereeGuarantor",
       COALESCE(NULLIF(s.photo_data_url,''),CASE WHEN s.mongo_source_data->>'photo' ~* '^(img|staff)_[a-z0-9_-]+\.(jpg|jpeg|png|webp)$' THEN '/api/media/staffs/'||(s.mongo_source_data->>'photo') ELSE NULL END) AS "photoDataUrl",
       s.must_change_passkey AS "mustChangePasskey",
       COALESCE(array_agg(DISTINCT r.name) FILTER (WHERE r.id IS NOT NULL), '{}') AS roles
     FROM staff s LEFT JOIN staff_roles sr ON sr.staff_id = s.id
     LEFT JOIN roles r ON r.id = sr.role_id GROUP BY s.id ORDER BY s.full_name`,
  );
  return res.json(result.rows);
});

router.get('/admin/staff/:id/activity', authenticate, requireAnyPermission(['staff:activity:read','audit:read']), async (req, res) => {
  const params=idSchema.safeParse(req.params.id);
  if(!params.success)return res.status(400).json({error:'Invalid staff ID'});
  const target=await query<{id:string}>('SELECT id FROM staff WHERE id=$1',[params.data]);
  if(!target.rows[0])return res.status(404).json({error:'Staff account not found'});
  const result=await query(`SELECT a.id,a.event_type,a.target_type,a.target_id,a.details,a.created_at,
    COALESCE(actor.full_name,'Former staff member') AS actor_name,COALESCE(target.full_name,'') AS subject_staff_name
    FROM audit_events a LEFT JOIN staff actor ON actor.id=a.actor_id
    LEFT JOIN staff target ON a.target_type='staff' AND target.id::text=a.target_id
    WHERE a.actor_id=$1 ORDER BY a.created_at DESC,a.id DESC`,[params.data]);
  return res.json(result.rows);
});

router.post('/admin/staff', authenticate, requirePermission('staff:create'), async (req, res) => {
  const body = validate(createStaffSchema, req.body, res);
  if (!body) return;
  const roleId = body.roleId || null;
  if (roleId && !req.actor!.permissions.includes('*') && !req.actor!.permissions.includes('roles:manage')) {
    return res.status(403).json({ error: 'Only the super admin can assign a role while creating a staff account' });
  }
  const role = roleId ? await query<{id:string;name:string}>('SELECT id,name FROM roles WHERE id=$1',[roleId]) : null;
  if (roleId && !role?.rows[0]) return res.status(404).json({error:'Role not found'});
  const id = crypto.randomUUID();
  const passkey = body.passkey;
  const photoDataUrl = body.photoDataUrl ? await persistImageDataUrl(body.photoDataUrl, 'staffs') : '';
  const lookup = lookupPasskey(passkey);
  const duplicate = await query('SELECT id FROM staff WHERE passkey_lookup = $1', [lookup]);
  if (duplicate.rows[0]) return res.status(409).json({ error: 'That passkey is already assigned to a staff member. Choose a different one.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO staff (id, full_name, passkey_lookup, passkey_hash, active, must_change_passkey,
         department, date_of_birth, phone_number, email, state_of_origin, lga, nationality, qualification,
         next_of_kin_name, next_of_kin_phone, home_address, referee_guarantor, photo_data_url)
       VALUES ($1, $2, $3, $4, true, false, $5, NULLIF($6, '')::date, $7, NULLIF($8, ''), $9, $10, $11, $12, $13, $14, $15, $16, NULLIF($17, ''))`,
      [id, body.fullName, lookup, await hashPasskey(passkey), body.department, body.dateOfBirth ?? '', body.phoneNumber,
        body.email, body.stateOfOrigin, body.lga, body.nationality, body.qualification, body.nextOfKinName,
        body.nextOfKinPhone, body.homeAddress, body.refereeGuarantor, photoDataUrl],
    );
    if(roleId)await client.query('INSERT INTO staff_roles(staff_id,role_id) VALUES($1,$2)',[id,roleId]);
    await client.query('INSERT INTO audit_events (actor_id, event_type, target_type, target_id,details) VALUES ($1, $2, $3, $4,$5)',
      [req.actor!.id, 'staff.created', 'staff', id,JSON.stringify({roleId,roleName:role?.rows[0]?.name??null})]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') return res.status(409).json({ error: 'That passkey is already assigned to a staff member. Choose a different one.' });
    throw error;
  } finally { client.release(); }
  return res.status(201).json({ id, fullName: body.fullName, active: true, roles: role?.rows[0]?[role.rows[0].name]:[], mustChangePasskey: false, photoDataUrl });
});

router.post('/admin/staff/:id/reset-passkey', authenticate, requireAnyPermission(['staff:credentials:manage','staff:update']), async (req, res) => {
  const params = idSchema.safeParse(req.params.id);
  if (!params.success) return res.status(400).json({ error: 'Invalid staff ID' });
  const target = await query<{ id: string }>('SELECT id FROM staff WHERE id = $1', [params.data]);
  if (!target.rows[0]) return res.status(404).json({ error: 'Staff account not found' });
  const passkey = generatePasskey();
  const resetIsSelf = params.data === req.actor!.id;
  await savePasskeyChange(params.data, passkey.lookup, await hashPasskey(passkey.value), !resetIsSelf, req.actor!.id, 'staff.passkey_reset');
  if (resetIsSelf) issueSession(res, req.actor!.id, passkey.lookup);
  return res.json({ passkey: passkey.value });
});

router.put('/admin/staff/:id/passkey', authenticate, requireAnyPermission(['staff:credentials:manage','staff:update']), async (req, res) => {
  const params = idSchema.safeParse(req.params.id);
  const body = validate(changeOwnPasskeySchema, req.body, res);
  if (!params.success) return res.status(400).json({ error: 'Invalid staff ID' });
  if (!body) return;
  const lookup = lookupPasskey(body.passkey);
  const duplicate = await query('SELECT id FROM staff WHERE passkey_lookup=$1 AND id<>$2', [lookup, params.data]);
  if (duplicate.rowCount) return res.status(409).json({ error: 'That passkey is already assigned to another staff member. Choose a different one.' });
  await savePasskeyChange(params.data, lookup, await hashPasskey(body.passkey), false, req.actor!.id, 'staff.passkey_changed_by_admin');
  if (params.data === req.actor!.id) issueSession(res, req.actor!.id, lookup);
  return res.json({ ok: true });
});

router.patch('/admin/staff/:id', authenticate, requirePermission('staff:update'), async (req, res) => {
  const params = idSchema.safeParse(req.params.id);
  const body = validate(staffUpdateSchema, req.body, res);
  if (!params.success) return res.status(400).json({ error: 'Invalid staff ID' });
  if (!body) return;
  if (params.data === req.actor!.id && body.active === false) {
    return res.status(409).json({ error: 'Ask another super admin to deactivate your account' });
  }
  const target = await query<{ id: string; active: boolean; system_admin: boolean }>(
    `SELECT s.id, s.active, COALESCE(bool_or(r.system_role), false) AS system_admin
     FROM staff s LEFT JOIN staff_roles sr ON sr.staff_id = s.id LEFT JOIN roles r ON r.id = sr.role_id
     WHERE s.id = $1 GROUP BY s.id`, [params.data],
  );
  const row = target.rows[0];
  if (!row) return res.status(404).json({ error: 'Staff account not found' });
  if (body.active === false && row.system_admin && row.active) {
    const count = await query<{ count: string }>(`SELECT count(DISTINCT s.id)::text AS count FROM staff s
      JOIN staff_roles sr ON sr.staff_id = s.id JOIN roles r ON r.id = sr.role_id
      WHERE s.active = true AND r.system_role = true`);
    if (Number(count.rows[0]?.count ?? 0) <= 1) return res.status(409).json({ error: 'Cannot deactivate the last super admin' });
  }
  const photoDataUrl = body.photoDataUrl?.startsWith('data:') ? await persistImageDataUrl(body.photoDataUrl, 'staffs') : body.photoDataUrl;
  await query(`UPDATE staff SET full_name=COALESCE($1,full_name), active=COALESCE($2,active),
    department=COALESCE($3,department),date_of_birth=CASE WHEN $4::text IS NULL THEN date_of_birth ELSE NULLIF($4,'')::date END,
    phone_number=COALESCE($5,phone_number),email=CASE WHEN $6::text IS NULL THEN email ELSE NULLIF($6,'') END,
    state_of_origin=COALESCE($7,state_of_origin),lga=COALESCE($8,lga),nationality=COALESCE($9,nationality),
    qualification=COALESCE($10,qualification),next_of_kin_name=COALESCE($11,next_of_kin_name),next_of_kin_phone=COALESCE($12,next_of_kin_phone),
    job_title=COALESCE($13,job_title),home_address=COALESCE($14,home_address),referee_guarantor=COALESCE($15,referee_guarantor),
    photo_data_url=COALESCE($16,photo_data_url),updated_at=now() WHERE id=$17`,
    [body.fullName??null,body.active??null,body.department??null,body.dateOfBirth??null,body.phoneNumber??null,body.email??null,body.stateOfOrigin??null,body.lga??null,body.nationality??null,body.qualification??null,body.nextOfKinName??null,body.nextOfKinPhone??null,body.jobTitle??null,body.homeAddress??null,body.refereeGuarantor??null,photoDataUrl??null,params.data]);
  await audit(req.actor!.id, 'staff.updated', 'staff', params.data, { fields: Object.keys(body) });
  return res.json({ id: params.data, ...body });
});

router.get('/admin/roles', authenticate, requirePermission('roles:manage'), async (_req, res) => {
  const result = await query(
    `SELECT r.id, r.name, r.description, r.system_role AS "systemRole",
       COALESCE(array_agg(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS "permissionCodes"
     FROM roles r LEFT JOIN role_permissions rp ON rp.role_id = r.id
     LEFT JOIN permissions p ON p.id = rp.permission_id GROUP BY r.id ORDER BY r.name`,
  );
  return res.json(result.rows);
});

router.post('/admin/roles', authenticate, requirePermission('roles:manage'), async (req, res) => {
  const body = validate(roleSchema, req.body, res);
  if (!body) return;
  const permissionCodes = body.permissionCodes ?? [];
  const unknown = permissionCodes.filter((code) => !permissionCatalog[code]);
  if (unknown.length) return res.status(400).json({ error: 'Unknown permission code', unknown });
  const id = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO roles (id, name, description) VALUES ($1, $2, $3)', [id, body.name, body.description]);
    for (const code of permissionCodes) {
      await client.query(`INSERT INTO role_permissions (role_id, permission_id)
        SELECT $1, id FROM permissions WHERE code = $2`, [id, code]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === '23505') return res.status(409).json({ error: 'Role already exists' });
    throw error;
  } finally { client.release(); }
  await audit(req.actor!.id, 'role.created', 'role', id, { permissionCodes: body.permissionCodes });
  return res.status(201).json({ id, name: body.name, description: body.description, systemRole: false, permissionCodes: body.permissionCodes });
});

router.put('/admin/roles/:id/permissions', authenticate, requirePermission('roles:manage'), async (req, res) => {
  const params = idSchema.safeParse(req.params.id);
  const body = validate(permissionSchema, req.body, res);
  if (!params.success) return res.status(400).json({ error: 'Invalid role ID' });
  if (!body) return;
  const unknown = body.permissionCodes.filter((code) => !permissionCatalog[code]);
  if (unknown.length) return res.status(400).json({ error: 'Unknown permission code', unknown });
  const role = await query<{ system_role: boolean }>('SELECT system_role FROM roles WHERE id = $1', [params.data]);
  if (!role.rows[0]) return res.status(404).json({ error: 'Role not found' });
  if (role.rows[0].system_role) return res.status(409).json({ error: 'The built-in super-admin role is immutable' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM role_permissions WHERE role_id = $1', [params.data]);
    for (const code of body.permissionCodes) {
      await client.query('INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions WHERE code = $2', [params.data, code]);
    }
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  await audit(req.actor!.id, 'role.permissions_changed', 'role', params.data, { permissionCodes: body.permissionCodes });
  return res.json({ id: params.data, permissionCodes: body.permissionCodes });
});

router.put('/admin/staff/:id/roles', authenticate, requirePermission('roles:manage'), async (req, res) => {
  const params = idSchema.safeParse(req.params.id);
  const schema = z.object({ roleIds: z.array(z.string().uuid()) });
  const body = validate(schema, req.body, res);
  if (!params.success) return res.status(400).json({ error: 'Invalid staff ID' });
  if (!body) return;
  if (params.data === req.actor!.id) {
    return res.status(409).json({ error: 'Ask another super admin to change your role assignments' });
  }
  const target = await query<{ id: string; active: boolean; had_admin: boolean }>(
    `SELECT s.id, s.active, COALESCE(bool_or(r.system_role), false) AS had_admin FROM staff s
     LEFT JOIN staff_roles sr ON sr.staff_id = s.id LEFT JOIN roles r ON r.id = sr.role_id
     WHERE s.id = $1 GROUP BY s.id`, [params.data],
  );
  if (!target.rows[0]) return res.status(404).json({ error: 'Staff account not found' });
  const roles = await query<{ id: string; system_role: boolean }>('SELECT id, system_role FROM roles WHERE id = ANY($1::uuid[])', [body.roleIds]);
  if (roles.rows.length !== new Set(body.roleIds).size) return res.status(400).json({ error: 'Unknown role ID' });
  const getsAdmin = roles.rows.some((role) => role.system_role);
  if (target.rows[0].had_admin && !getsAdmin && target.rows[0].active) {
    const count = await query<{ count: string }>(`SELECT count(DISTINCT s.id)::text AS count FROM staff s JOIN staff_roles sr ON sr.staff_id = s.id
      JOIN roles r ON r.id = sr.role_id WHERE s.active = true AND r.system_role = true`);
    if (Number(count.rows[0]?.count ?? 0) <= 1) return res.status(409).json({ error: 'Cannot remove the last super admin' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM staff_roles WHERE staff_id = $1', [params.data]);
    for (const roleId of body.roleIds) await client.query('INSERT INTO staff_roles (staff_id, role_id) VALUES ($1, $2)', [params.data, roleId]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  await audit(req.actor!.id, 'staff.roles_changed', 'staff', params.data, { roleIds: body.roleIds });
  return res.status(204).end();
});

router.get('/admin/audit', authenticate, requirePermission('audit:read'), async (req, res) => {
  const rawLimit = Number(req.query.limit ?? 100);
  const limit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(rawLimit, 500)) : 100;
  const result = await query('SELECT * FROM audit_events ORDER BY created_at DESC LIMIT $1', [limit]);
  return res.json(result.rows);
});

router.get('/drugs', authenticate, requirePermission('drugs:read'), async (req, res) => {
  const search = String(req.query.q ?? '').trim().slice(0, 120);
  const status = String(req.query.status ?? 'all');
  if (!['all', 'real', 'demo', 'expired', 'expiring', 'in_stock', 'low_stock'].includes(status)) {
    return res.status(400).json({ error: 'Unknown inventory filter' });
  }
  const result = await query(
    `WITH stock AS (
       SELECT drug_id,
         COALESCE(sum(remaining_quantity) FILTER (WHERE NOT is_demo AND expiry_date >= CURRENT_DATE), 0) AS usable_quantity,
         COALESCE(sum(remaining_quantity) FILTER (WHERE NOT is_demo AND expiry_date < CURRENT_DATE), 0) AS expired_quantity,
         COALESCE(sum(remaining_quantity) FILTER (WHERE is_demo), 0) AS demo_quantity
       FROM drug_batches GROUP BY drug_id
     )
     SELECT d.id AS drug_id, d.name, d.generic_name, d.strength, d.dosage_form,
       d.base_unit, d.manufacturer, d.low_stock_threshold, d.expiry_warning_days,
       s.usable_quantity, s.expired_quantity, s.demo_quantity,
       b.id AS batch_id, b.batch_number, b.quantity AS received_quantity,
       b.base_quantity, b.remaining_quantity, b.is_demo, b.purchase_cost_per_base, b.sale_price_per_base,
       ru.unit_name AS received_unit, ru.factor_to_base AS received_factor, b.expiry_date::text AS expiry_date,
       COALESCE((SELECT json_agg(json_build_object('name', u.unit_name, 'factorToBase', u.factor_to_base)
         ORDER BY u.factor_to_base DESC) FROM drug_units u WHERE u.drug_id = d.id), '[]'::json) AS units,
       CASE WHEN b.expiry_date IS NULL THEN 'unknown'
            WHEN b.expiry_date < CURRENT_DATE THEN 'expired'
            WHEN b.expiry_date <= CURRENT_DATE + d.expiry_warning_days THEN 'expiring'
            ELSE 'in_date' END AS expiry_status
     FROM drug_catalog d JOIN drug_batches b ON b.drug_id = d.id
       JOIN drug_units ru ON ru.id = b.received_unit_id
       JOIN stock s ON s.drug_id = d.id
     WHERE ($1 = '' OR d.name ILIKE '%' || $1 || '%' OR d.generic_name ILIKE '%' || $1 || '%'
       OR d.strength ILIKE '%' || $1 || '%' OR d.manufacturer ILIKE '%' || $1 || '%' OR b.batch_number ILIKE '%' || $1 || '%')
       AND ($2 = 'all'
         OR ($2 = 'real' AND NOT b.is_demo)
         OR ($2 = 'demo' AND b.is_demo)
         OR ($2 = 'expired' AND b.expiry_date < CURRENT_DATE)
          OR ($2 = 'expiring' AND b.expiry_date >= CURRENT_DATE AND b.expiry_date <= CURRENT_DATE + d.expiry_warning_days)
         OR ($2 = 'in_stock' AND s.usable_quantity > 0)
         OR ($2 = 'low_stock' AND d.low_stock_threshold > 0 AND s.usable_quantity <= d.low_stock_threshold))
     ORDER BY b.expiry_date, d.name, b.batch_number LIMIT 500`,
    [search, status],
  );
  return res.json(result.rows);
});

router.post('/drugs', authenticate, requirePermission('drugs:manage'), async (req, res) => {
  const body = validate(drugSchema, req.body, res);
  if (!body) return;
  const unitDefinitions = [{ name: body.baseUnit, factorToBase: 1 }, ...(body.additionalUnits ?? [])];
  const normalizedUnitNames = unitDefinitions.map((unit) => unit.name.toLocaleLowerCase());
  if (new Set(normalizedUnitNames).size !== normalizedUnitNames.length) {
    return res.status(400).json({ error: 'Each inventory unit name must be unique' });
  }
  if (!normalizedUnitNames.includes(body.receivedUnit.toLocaleLowerCase())) {
    return res.status(400).json({ error: 'Select a received unit that has a conversion defined' });
  }
  const client = await pool.connect();
  let batchId = '';
  let drugId = '';
  try {
    await client.query('BEGIN');
    const drug = await client.query<{ id: string }>(
      `INSERT INTO drug_catalog (name, generic_name, strength, dosage_form, base_unit, manufacturer, low_stock_threshold, expiry_warning_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (lower(name), lower(strength), lower(dosage_form), lower(base_unit))
      DO UPDATE SET updated_at = now(), low_stock_threshold = EXCLUDED.low_stock_threshold,
         expiry_warning_days = EXCLUDED.expiry_warning_days, is_demo = FALSE
       RETURNING id`,
      [body.name, body.genericName, body.strength, body.dosageForm, body.baseUnit, body.manufacturer, body.lowStockThreshold, body.expiryWarningDays],
    );
    drugId = drug.rows[0]!.id;
    for (const unit of unitDefinitions) {
      const savedUnit = await client.query<{ id: string }>(
        `INSERT INTO drug_units (drug_id, unit_name, factor_to_base, is_base)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (drug_id, lower(unit_name)) DO UPDATE
           SET factor_to_base = drug_units.factor_to_base
           WHERE drug_units.factor_to_base = EXCLUDED.factor_to_base
         RETURNING id`,
        [drugId, unit.name, unit.factorToBase, unit.name.toLocaleLowerCase() === body.baseUnit.toLocaleLowerCase()],
      );
      if (!savedUnit.rows[0]) {
        const mismatch = new Error(`Conversion for ${unit.name} conflicts with the saved conversion for this drug`);
        (mismatch as Error & { code?: string }).code = 'UNIT_MISMATCH';
        throw mismatch;
      }
    }
    const receivedUnit = await client.query<{ id: string; factor_to_base: string }>(
      'SELECT id, factor_to_base FROM drug_units WHERE drug_id = $1 AND lower(unit_name) = lower($2)',
      [drugId, body.receivedUnit],
    );
    const received = receivedUnit.rows[0]!;
    const baseQuantity = body.batchQuantity * Number(received.factor_to_base);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO drug_batches (drug_id, batch_number, quantity, received_unit_id, base_quantity, remaining_quantity,
          purchase_cost_per_base, sale_price_per_base, expiry_date, created_by)
       VALUES ($1, $2, $3, $4, $5, $5, $6::numeric / $7::numeric, $8::numeric / $7::numeric, $9, $10) RETURNING id`,
      [drugId, body.batchNumber, body.batchQuantity, received.id, baseQuantity, body.purchaseUnitCost, Number(received.factor_to_base), body.saleUnitPrice, body.expiryDate, req.actor!.id],
    );
    batchId = inserted.rows[0]!.id;
    await client.query(
      `INSERT INTO drug_stock_movements (drug_id, batch_id, actor_id, movement_type, quantity_base, cost_amount, currency_code, notes)
       VALUES ($1, $2, $3, 'received', $4, $5::numeric * $6::numeric, 'NGN', 'Stock received')`,
      [drugId, batchId, req.actor!.id, baseQuantity, body.batchQuantity, body.purchaseUnitCost],
    );
    await client.query(
      `INSERT INTO audit_events (actor_id, event_type, target_type, target_id, details)
       VALUES ($1, 'drug.batch_added', 'drug_batch', $2, $3)`,
      [req.actor!.id, batchId, JSON.stringify({ drugId, name: body.name, batchNumber: body.batchNumber, quantity: body.batchQuantity, unit: body.receivedUnit, baseQuantity, baseUnit: body.baseUnit, purchaseAmount: body.batchQuantity * body.purchaseUnitCost, currency: 'NGN', expiryDate: body.expiryDate })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as { code?: string }).code === 'UNIT_MISMATCH') return res.status(409).json({ error: (error as Error).message });
    if ((error as { code?: string }).code === '23505') return res.status(409).json({ error: 'That batch number already exists for this drug' });
    throw error;
  } finally { client.release(); }
  return res.status(201).json({ id: batchId, message: 'Drug batch added' });
});
router.patch('/drugs/:id',authenticate,requirePermission('drugs:manage'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid drug id'});
 const b=validate(drugEditSchema,req.body,res);if(!b)return;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const catalog=await client.query('SELECT id FROM drug_catalog WHERE id=$1 FOR UPDATE',[id.data]);
  if(!catalog.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Drug not found'})}
  const batchResult=await client.query<{id:string;batch_number:string;remaining_quantity:string;is_demo:boolean}>(
   'SELECT id,batch_number,remaining_quantity,is_demo FROM drug_batches WHERE id=$1 AND drug_id=$2 FOR UPDATE',[b.batchId,id.data]);
  const batch=batchResult.rows[0];
  if(!batch){await client.query('ROLLBACK');return res.status(404).json({error:'Drug batch not found'})}
  if(batch.is_demo){await client.query('ROLLBACK');return res.status(403).json({error:'Demo batches are read-only'})}
  const unit=await client.query<{id:string;factor_to_base:string}>('SELECT id,factor_to_base FROM drug_units WHERE drug_id=$1 AND lower(unit_name)=lower($2)',[id.data,b.receivedUnit]);
  if(!unit.rows[0]){await client.query('ROLLBACK');return res.status(400).json({error:'Select a measurement unit defined for this drug'})}
  const duplicate=await client.query('SELECT 1 FROM drug_batches WHERE drug_id=$1 AND lower(batch_number)=lower($2) AND id<>$3',[id.data,b.batchNumber,b.batchId]);
  if(duplicate.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'That batch number already exists for this drug'})}
  const receivedQuantity=Number(b.receivedQuantity.toFixed(3));
  const factor=Number(unit.rows[0].factor_to_base);
  const baseQuantity=receivedQuantity*factor;
  const remainingQuantity=b.remainingQuantity*factor;
  if(remainingQuantity>baseQuantity+0.000001){await client.query('ROLLBACK');return res.status(400).json({error:'Amount left in this batch cannot exceed its received quantity'})}
  await client.query(`UPDATE drug_catalog SET name=$2,generic_name=$3,strength=$4,dosage_form=$5,manufacturer=$6,low_stock_threshold=$7,expiry_warning_days=$8,updated_at=now() WHERE id=$1`,
   [id.data,b.name,b.genericName,b.strength,b.dosageForm,b.manufacturer,b.lowStockThreshold,b.expiryWarningDays]);
  await client.query(`UPDATE drug_batches SET batch_number=$2,quantity=$3,received_unit_id=$4,base_quantity=$5,remaining_quantity=$6,
   depleted_at=CASE WHEN $6::numeric=0 AND remaining_quantity>0 THEN now() WHEN $6::numeric>0 THEN NULL ELSE depleted_at END,
   expiry_date=$7,purchase_cost_per_base=$8,sale_price_per_base=$9 WHERE id=$1`,
   [b.batchId,b.batchNumber,receivedQuantity,unit.rows[0].id,baseQuantity,remainingQuantity,b.expiryDate,b.purchaseCostPerReceivedUnit/factor,b.salePricePerReceivedUnit/factor]);
  const difference=remainingQuantity-Number(batch.remaining_quantity);
  if(Math.abs(difference)>0.000001)await client.query(`INSERT INTO drug_stock_movements(drug_id,batch_id,actor_id,movement_type,quantity_base,notes)
   VALUES($1,$2,$3,$4,$5,$6)`,[id.data,b.batchId,req.actor!.id,difference>0?'adjusted_in':'adjusted_out',Math.abs(difference),`Inventory edit changed the batch balance from ${batch.remaining_quantity} to ${remainingQuantity} base units.`]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'drug.updated','drug_batch',$2,$3)`,
   [req.actor!.id,b.batchId,JSON.stringify({drugId:id.data,name:b.name,batchNumber:b.batchNumber,receivedQuantity,receivedUnit:b.receivedUnit,remainingQuantity,expiryDate:b.expiryDate,purchaseCostPerReceivedUnit:b.purchaseCostPerReceivedUnit,salePricePerReceivedUnit:b.salePricePerReceivedUnit,lowStockThreshold:b.lowStockThreshold,expiryWarningDays:b.expiryWarningDays})]);
  await client.query('COMMIT');
  return res.json({ok:true});
 }catch(error){await client.query('ROLLBACK');if((error as {code?:string}).code==='23505')return res.status(409).json({error:'That batch number already exists for this drug'});throw error}finally{client.release()}
});

router.get('/drugs/alerts', authenticate, requirePermission('drugs:read'), async (_req, res) => {
  const [expiring, expired, lowStock, outOfStock, demoExpiring, demoExpired, demoLowStock, demoOutOfStock] = await Promise.all([
    query(`SELECT d.id AS drug_id, d.name, d.strength, d.base_unit, b.id AS batch_id, b.batch_number,
        b.remaining_quantity, b.expiry_date::text AS expiry_date
      FROM drug_batches b JOIN drug_catalog d ON d.id = b.drug_id
      WHERE NOT b.is_demo AND b.remaining_quantity > 0 AND b.expiry_date >= CURRENT_DATE AND b.expiry_date <= CURRENT_DATE + d.expiry_warning_days
      ORDER BY b.expiry_date, d.name`),
    query(`SELECT d.id AS drug_id, d.name, d.strength, d.base_unit, b.id AS batch_id, b.batch_number,
        b.remaining_quantity, b.expiry_date::text AS expiry_date
      FROM drug_batches b JOIN drug_catalog d ON d.id = b.drug_id
      WHERE NOT b.is_demo AND b.remaining_quantity > 0 AND b.expiry_date < CURRENT_DATE
      ORDER BY b.expiry_date, d.name`),
    query(`SELECT d.id AS drug_id,d.name,d.strength,d.base_unit,d.low_stock_threshold,
        COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE),0) AS usable_quantity
      FROM drug_catalog d LEFT JOIN drug_batches b ON b.drug_id=d.id AND NOT b.is_demo
      WHERE NOT d.is_demo
      GROUP BY d.id HAVING d.low_stock_threshold>0
        AND COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE),0)>0
        AND COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE),0)<=d.low_stock_threshold
      ORDER BY d.name`),
    query(`SELECT d.id AS drug_id, d.name, d.strength, d.base_unit
      FROM drug_catalog d LEFT JOIN drug_batches b ON b.drug_id = d.id AND NOT b.is_demo
      WHERE NOT d.is_demo
      GROUP BY d.id HAVING COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE), 0) = 0
      ORDER BY d.name`),
    query(`SELECT d.id AS drug_id,d.name,d.strength,d.base_unit,b.id AS batch_id,b.batch_number,b.remaining_quantity,b.expiry_date::text AS expiry_date
      FROM drug_batches b JOIN drug_catalog d ON d.id=b.drug_id
      WHERE b.is_demo AND b.remaining_quantity>0 AND b.expiry_date>=CURRENT_DATE
        AND b.expiry_date<=CURRENT_DATE+d.expiry_warning_days ORDER BY b.expiry_date,d.name`),
    query(`SELECT d.id AS drug_id,d.name,d.strength,d.base_unit,b.id AS batch_id,b.batch_number,b.remaining_quantity,b.expiry_date::text AS expiry_date
      FROM drug_batches b JOIN drug_catalog d ON d.id=b.drug_id
      WHERE b.is_demo AND b.remaining_quantity>0 AND b.expiry_date<CURRENT_DATE ORDER BY b.expiry_date,d.name`),
    query(`SELECT d.id AS drug_id,d.name,d.strength,d.base_unit,d.low_stock_threshold,
        COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.is_demo AND b.expiry_date>=CURRENT_DATE),0) AS usable_quantity
      FROM drug_catalog d LEFT JOIN drug_batches b ON b.drug_id=d.id
      WHERE d.is_demo GROUP BY d.id HAVING d.low_stock_threshold>0
        AND COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.is_demo AND b.expiry_date>=CURRENT_DATE),0)>0
        AND COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.is_demo AND b.expiry_date>=CURRENT_DATE),0)<=d.low_stock_threshold ORDER BY d.name`),
    query(`SELECT d.id AS drug_id,d.name,d.strength,d.base_unit FROM drug_catalog d LEFT JOIN drug_batches b ON b.drug_id=d.id
      WHERE d.is_demo GROUP BY d.id
      HAVING COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.is_demo AND b.expiry_date>=CURRENT_DATE),0)=0 ORDER BY d.name`),
  ]);
  return res.json({ expiring: expiring.rows, expired: expired.rows, lowStock: lowStock.rows, outOfStock: outOfStock.rows,
    demo: { expiring: demoExpiring.rows, expired: demoExpired.rows, lowStock: demoLowStock.rows, outOfStock: demoOutOfStock.rows } });
});

router.get('/drugs/audit', authenticate, requirePermission('drugs:read'), async (req, res) => {
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  const validDate = (value: string | null) => value === null || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'Dates must use YYYY-MM-DD format' });
  const dateFilter = `m.is_demo = false AND ($1::date IS NULL OR m.occurred_at >= $1::date) AND ($2::date IS NULL OR m.occurred_at < $2::date + INTERVAL '1 day')`;
  const [summary, expiredValue, batchPerformance, bestSelling, expiredBatches, damagedStock, outOfStock] = await Promise.all([
    query(`SELECT
        COALESCE(sum(cost_amount) FILTER (WHERE movement_type = 'received'), 0) AS purchases,
        COALESCE(sum(revenue_amount) FILTER (WHERE movement_type = 'sale'), 0) AS sales_revenue,
        COALESCE(sum(cost_amount) FILTER (WHERE movement_type = 'sale'), 0) AS cost_of_goods_sold,
        COALESCE(sum(profit_loss) FILTER (WHERE movement_type = 'sale'), 0) AS gross_profit,
        COALESCE(sum(cost_amount) FILTER (WHERE movement_type IN ('damaged','expired')), 0) AS write_off_losses,
        COALESCE(sum(profit_loss), 0) AS net_result
      FROM drug_stock_movements m WHERE ${dateFilter}`, [from, to]),
    query(`SELECT COALESCE(sum(b.remaining_quantity * b.purchase_cost_per_base),0) AS value
      FROM drug_batches b WHERE NOT b.is_demo AND b.expiry_date < CURRENT_DATE AND b.remaining_quantity > 0`),
    query(`SELECT d.name, b.batch_number,
        COALESCE(sum(m.profit_loss) FILTER (WHERE m.movement_type = 'sale'),0) AS sales_profit,
        COALESCE(sum(m.cost_amount) FILTER (WHERE m.movement_type IN ('damaged','expired')),0) AS write_off_loss,
        COALESCE(sum(m.profit_loss),0) AS net_result
      FROM drug_stock_movements m JOIN drug_batches b ON b.id=m.batch_id JOIN drug_catalog d ON d.id=m.drug_id
      WHERE ${dateFilter} GROUP BY d.name,b.batch_number`, [from, to]),
    query(`SELECT d.name,d.base_unit,COALESCE(sum(m.quantity_base),0) AS quantity_sold,
        count(*) AS sale_count
      FROM drug_stock_movements m JOIN drug_catalog d ON d.id=m.drug_id
      WHERE m.movement_type='sale' AND ${dateFilter}
      GROUP BY d.id ORDER BY sum(m.quantity_base) DESC LIMIT 10`, [from, to]),
    query(`SELECT d.name,d.strength,d.base_unit,b.batch_number,b.remaining_quantity,b.expiry_date::text AS expiry_date,
        b.purchase_cost_per_base,(b.remaining_quantity*b.purchase_cost_per_base) AS at_risk_cost,
        COALESCE(sum(m.quantity_base),0) AS written_off_quantity,COALESCE(sum(m.cost_amount),0) AS written_off_loss
      FROM drug_batches b JOIN drug_catalog d ON d.id=b.drug_id
      LEFT JOIN drug_stock_movements m ON m.batch_id=b.id AND m.movement_type='expired' AND ${dateFilter}
      WHERE NOT b.is_demo AND b.expiry_date<CURRENT_DATE
      GROUP BY d.name,d.strength,d.base_unit,b.id
      HAVING b.remaining_quantity>0 OR COALESCE(sum(m.quantity_base),0)>0
      ORDER BY b.expiry_date`, [from, to]),
    query(`SELECT d.name,b.batch_number,m.quantity_base,m.cost_amount,m.notes,m.occurred_at,s.full_name AS recorded_by
      FROM drug_stock_movements m JOIN drug_catalog d ON d.id=m.drug_id JOIN drug_batches b ON b.id=m.batch_id
      LEFT JOIN staff s ON s.id=m.actor_id
      WHERE m.movement_type='damaged' AND ${dateFilter} ORDER BY m.occurred_at DESC LIMIT 100`, [from, to]),
    query(`SELECT d.name,d.strength,d.base_unit FROM drug_catalog d LEFT JOIN drug_batches b ON b.drug_id=d.id AND NOT b.is_demo
      WHERE NOT d.is_demo
      GROUP BY d.id HAVING COALESCE(sum(b.remaining_quantity) FILTER (WHERE b.expiry_date>=CURRENT_DATE),0)=0 ORDER BY d.name`),
  ]);
  const batches = batchPerformance.rows as { name: string; batch_number: string; sales_profit: string; write_off_loss: string; net_result: string }[];
  const rankedProfit = [...batches].filter((batch) => Number(batch.net_result) > 0).sort((a, b) => Number(b.net_result) - Number(a.net_result))[0] ?? null;
  const rankedLoss = [...batches].filter((batch) => Number(batch.net_result) < 0).sort((a, b) => Number(a.net_result) - Number(b.net_result))[0] ?? null;
  return res.json({
    currency: 'NGN', range: { from, to }, summary: { ...summary.rows[0], expired_stock_at_cost: expiredValue.rows[0]?.value ?? '0' },
    bestProfitBatch: rankedProfit, largestLossBatch: rankedLoss, bestSellingDrugs: bestSelling.rows,
    expiredBatches: expiredBatches.rows, damagedStock: damagedStock.rows, outOfStock: outOfStock.rows,
  });
});

router.get('/drugs/:id/history',authenticate,requireAnyPermission(['drug_history:read','drug_history:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid drug id'});
 const drug=await query('SELECT id,name,generic_name,strength,base_unit FROM drug_catalog WHERE id=$1',[id.data]);
 if(!drug.rows[0])return res.status(404).json({error:'Drug not found'});
 const [batches,prescriptions,movements]=await Promise.all([
  query(`SELECT b.id AS batch_id,b.batch_number,b.quantity AS received_quantity,b.remaining_quantity,b.expiry_date::text AS expiry_date,
    b.depleted_at,CASE WHEN b.expiry_date IS NULL THEN 'unknown' WHEN b.expiry_date<CURRENT_DATE THEN 'expired' ELSE 'in_date' END AS expiry_status,
    s.full_name AS received_by
    FROM drug_batches b LEFT JOIN staff s ON s.id=b.created_by WHERE b.drug_id=$1 AND NOT b.is_demo ORDER BY b.created_at DESC`,[id.data]),
  query(`SELECT p.id,p.patient_id,p.patient_name,p.patient_status_at_prescription,p.workflow_status,p.payment_status,p.bill_amount_ngn,p.prescribed_quantity,p.prescribed_unit,p.quantity_base,p.dose,p.frequency,p.duration,p.notes,p.status,p.prescribed_at,
    s.full_name AS prescribed_by,COALESCE(sum(m.quantity_base) FILTER(WHERE m.movement_type='sale'),0) AS dispensed_quantity_base
    FROM drug_prescriptions p JOIN staff s ON s.id=p.prescribed_by
    LEFT JOIN drug_stock_movements m ON m.prescription_id=p.id
    WHERE p.drug_id=$1 GROUP BY p.id,s.full_name ORDER BY p.prescribed_at DESC`,[id.data]),
  query(`SELECT m.id,m.batch_id,b.batch_number,m.movement_type,m.quantity_base,m.patient_name,m.prescription_id,m.notes,m.occurred_at,
    s.full_name AS recorded_by,p.patient_name AS prescription_patient,ps.full_name AS prescribed_by
    FROM drug_stock_movements m JOIN drug_batches b ON b.id=m.batch_id LEFT JOIN staff s ON s.id=m.actor_id
    LEFT JOIN drug_prescriptions p ON p.id=m.prescription_id LEFT JOIN staff ps ON ps.id=p.prescribed_by
    WHERE m.drug_id=$1 AND NOT m.is_demo ORDER BY m.occurred_at DESC LIMIT 500`,[id.data]),
 ]);
 return res.json({drug:drug.rows[0],batches:batches.rows,prescriptions:prescriptions.rows,movements:movements.rows});
});

router.post('/drugs/:id/prescriptions',authenticate,requireAnyPermission(['prescriptions:create','drug_history:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid drug id'});
 const b=validate(drugPrescriptionSchema,req.body,res);if(!b)return;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const drug=await client.query('SELECT id FROM drug_catalog WHERE id=$1 FOR SHARE',[id.data]);
  if(!drug.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Drug not found'})}
  const unit=await client.query<{id:string;factor_to_base:string}>('SELECT id,factor_to_base FROM drug_units WHERE drug_id=$1 AND lower(unit_name)=lower($2)',[id.data,b.unitName]);
  if(!unit.rows[0]){await client.query('ROLLBACK');return res.status(400).json({error:'Select a measurement unit defined for this drug'})}
  const patient=await client.query<{id:string;full_name:string;patient_status:'inpatient'|'outpatient'|'emergency'}>('SELECT id,full_name,patient_status FROM patients WHERE id=$1 FOR SHARE',[b.patientId]);
  if(!patient.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}
  const quantityBase=b.quantity*Number(unit.rows[0].factor_to_base);
  const price=await client.query<{sale_price_per_base:string;remaining_quantity:string}>(`SELECT sale_price_per_base,remaining_quantity FROM drug_batches WHERE drug_id=$1 AND NOT is_demo AND expiry_date>=CURRENT_DATE AND remaining_quantity>0 ORDER BY expiry_date,created_at FOR SHARE`,[id.data]);
  let unpricedQuantity=quantityBase;let billAmount=0;for(const batch of price.rows){if(unpricedQuantity<=0.000001)break;const quantity=Math.min(unpricedQuantity,Number(batch.remaining_quantity));billAmount+=quantity*Number(batch.sale_price_per_base);unpricedQuantity-=quantity}
  if(unpricedQuantity>0.000001){await client.query('ROLLBACK');return res.status(409).json({error:'There is not enough unexpired, priced stock to fulfil this prescription'})}
  const amount=billAmount.toFixed(2);const patientStatus=patient.rows[0].patient_status;const workflowStatus=patientStatus==='inpatient'?'awaiting_cashier':patientStatus==='emergency'?'pharmacy_queue':'checkout_pending';const paymentStatus=patientStatus==='inpatient'?'not_billed':'awaiting_payment';
  const saved=await client.query<{id:string}>(`INSERT INTO drug_prescriptions(drug_id,patient_id,patient_name,prescribed_by,prescribed_quantity,prescribed_unit,quantity_base,dose,frequency,duration,notes,patient_status_at_prescription,workflow_status,payment_status,bill_amount_ngn)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [id.data,b.patientId,patient.rows[0].full_name,req.actor!.id,b.quantity,b.unitName,quantityBase,b.dose,b.frequency,b.duration,b.notes,patientStatus,workflowStatus,paymentStatus,amount]);
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'drug.prescribed','drug_prescription',$2,$3)`,
    [req.actor!.id,saved.rows[0]!.id,JSON.stringify({drugId:id.data,patientId:b.patientId,patientName:patient.rows[0].full_name,patientStatus,workflowStatus,billAmountNgn:amount,quantity:b.quantity,unit:b.unitName,dose:b.dose,frequency:b.frequency,duration:b.duration})]);
  await client.query('COMMIT');return res.status(201).json({id:saved.rows[0]!.id,workflowStatus,billAmountNgn:amount});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.get('/patients/:id/prescription-options',authenticate,requirePermission('drug_history:manage'),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});
 const patient=await query('SELECT id FROM patients WHERE id=$1',[patientId.data]);if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});
 return res.json((await query(`SELECT d.id,d.name,d.generic_name,d.strength,d.dosage_form,d.base_unit,
  COALESCE((SELECT min(b.sale_price_per_base) FROM drug_batches b WHERE b.drug_id=d.id AND NOT b.is_demo AND b.expiry_date>=CURRENT_DATE),0)::text AS sale_price_per_base,
  COALESCE((SELECT sum(b.remaining_quantity) FROM drug_batches b WHERE b.drug_id=d.id AND NOT b.is_demo AND b.expiry_date>=CURRENT_DATE),0)::text AS usable_quantity,
  COALESCE((SELECT json_agg(json_build_object('name',u.unit_name,'factorToBase',u.factor_to_base) ORDER BY u.factor_to_base) FROM drug_units u WHERE u.drug_id=d.id),'[]'::json) AS units
  FROM drug_catalog d WHERE NOT d.is_demo ORDER BY d.name,d.strength`)).rows);
});
router.get('/medication-patient-candidates',authenticate,requirePermission('drug_history:manage'),async(req,res)=>{
 const q=String(req.query.q??'').trim().slice(0,100);return res.json((await query(`SELECT id,full_name,patient_number,patient_status FROM patients WHERE $1='' OR full_name ILIKE '%'||$1||'%' OR patient_number ILIKE '%'||$1||'%' OR COALESCE(mongo_id,'') ILIKE '%'||$1||'%' OR btrim(COALESCE(mongo_data->>'hop','')) ILIKE '%'||$1||'%' ORDER BY full_name LIMIT 500`,[q])).rows);
});

router.get('/patients/:id/drug-prescriptions',authenticate,requireAnyPermission(['prescriptions:read','prescriptions:create','prescriptions:approve','prescriptions:dispense','drug_history:read','drug_history:manage','checkout:read','checkout:manage','patients:billing:read','patients:billing:manage','finance:transactions:read','patients:manage']),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT p.id,p.drug_id,d.name AS drug_name,d.strength,d.base_unit,p.patient_name,p.patient_status_at_prescription,p.workflow_status,p.payment_status,p.bill_amount_ngn,
  p.prescription_group_id,p.instruction,p.interval_hours,p.duration_days,p.dose_amount,p.dose_unit,p.prescribed_quantity,p.prescribed_unit,p.dose,p.frequency,p.duration,p.notes,p.status,p.prescribed_at,s.full_name AS prescribed_by,
  cs.full_name AS cashier_name,ps.full_name AS dispensed_by,pay.payment_method,pay.reference,pay.paid_at
  FROM drug_prescriptions p JOIN drug_catalog d ON d.id=p.drug_id JOIN staff s ON s.id=p.prescribed_by
  LEFT JOIN staff cs ON cs.id=p.cashier_approved_by LEFT JOIN staff ps ON ps.id=p.dispensed_by LEFT JOIN drug_prescription_payments pay ON pay.prescription_id=p.id
  WHERE p.patient_id=$1 ORDER BY p.prescribed_at DESC`,[patientId.data])).rows);
});
router.get('/patients/:id/historical-prescriptions',authenticate,requireAnyPermission(['prescriptions:read','prescriptions:create','drug_history:read','drug_history:manage','patients:manage']),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});
 return res.json((await query(`SELECT r.source_mongo_id,r.patient_mongo_id,r.instruction,r.doctor_reference,
  COALESCE(NULLIF(s.full_name,''),NULLIF(r.doctor_reference,''),'Unknown clinician') AS doctor_name,r.time_stamp,r.status,r.tag,r.flag,r.oid,
  COALESCE(jsonb_agg(jsonb_build_object('sourceEntryMongoId',i.source_entry_mongo_id,'drugs',i.drugs,'quantity',i.quantity,'price',i.price,
   'days',i.days,'daysOn',i.days_on,'dosage',i.dosage,'time',i.time_text,'status',i.status,'timeStamp',i.time_stamp,'id',i.source_id)
   ORDER BY i.position) FILTER(WHERE i.id IS NOT NULL),'[]'::jsonb) AS items
  FROM mongo_prescription_records r LEFT JOIN staff s ON s.id=r.doctor_id LEFT JOIN mongo_prescription_items i ON i.prescription_record_id=r.id
  WHERE r.patient_id=$1 OR EXISTS(SELECT 1 FROM patients p WHERE p.id=$1 AND p.mongo_id=r.patient_mongo_id)
  GROUP BY r.id,s.full_name ORDER BY r.time_stamp DESC,r.source_mongo_id DESC`,[patientId.data])).rows);
});
router.post('/patients/:id/drug-prescriptions',authenticate,requireAnyPermission(['prescriptions:create','drug_history:manage']),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);const body=validate(prescriptionCartSchema,req.body,res);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});if(!body)return;if(new Set(body.items.map(item=>item.drugId)).size!==body.items.length)return res.status(400).json({error:'A drug cannot be added more than once to the same prescription'});const client=await pool.connect();
 try{await client.query('BEGIN');const patient=await client.query<{id:string;full_name:string;patient_status:'inpatient'|'outpatient'|'emergency'}>('SELECT id,full_name,patient_status FROM patients WHERE id=$1 FOR SHARE',[patientId.data]);const person=patient.rows[0];if(!person){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}
  const groupId=randomUUID();const created:{id:string;drugId:string;billAmountNgn:string;totalQuantity:string;unit:string}[]=[];const remainingByBatch=new Map<string,number>();
  for(const item of body.items){const drug=await client.query<{name:string;strength:string}>('SELECT name,strength FROM drug_catalog WHERE id=$1 AND NOT is_demo',[item.drugId]);if(!drug.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'A selected drug is no longer available'})}
   const unit=await client.query<{factor_to_base:string}>('SELECT factor_to_base FROM drug_units WHERE drug_id=$1 AND lower(unit_name)=lower($2)',[item.drugId,item.doseUnit]);if(!unit.rows[0]){await client.query('ROLLBACK');return res.status(400).json({error:`${item.doseUnit} is not a configured unit for ${drug.rows[0].name}`})}
   const dosesPerDay=24/item.intervalHours;const totalQuantity=Number((item.doseAmount*dosesPerDay*item.durationDays).toFixed(3));const totalBase=totalQuantity*Number(unit.rows[0].factor_to_base);
   const batches=await client.query<{id:string;remaining_quantity:string;sale_price_per_base:string}>('SELECT id,remaining_quantity,sale_price_per_base FROM drug_batches WHERE drug_id=$1 AND NOT is_demo AND expiry_date>=CURRENT_DATE AND remaining_quantity>0 ORDER BY expiry_date,created_at FOR UPDATE',[item.drugId]);let need=totalBase;let bill=0;
   for(const batch of batches.rows){if(need<=0.000001)break;const available=remainingByBatch.get(batch.id)??Number(batch.remaining_quantity);const amount=Math.min(need,available);if(amount<=0)continue;bill+=amount*Number(batch.sale_price_per_base);remainingByBatch.set(batch.id,available-amount);need-=amount}
   if(need>0.000001){await client.query('ROLLBACK');return res.status(409).json({error:`Not enough unexpired stock to fill the prescribed course of ${drug.rows[0].name}`})}
   const lineBill=bill.toFixed(2);const workflowStatus=body.patientStatus==='inpatient'?'awaiting_cashier':body.patientStatus==='emergency'?'pharmacy_queue':'checkout_pending';const paymentStatus=body.patientStatus==='inpatient'?'not_billed':'awaiting_payment';const dose=`${item.doseAmount} ${item.doseUnit}`;const frequency=`Every ${item.intervalHours} hours`;const duration=`${item.durationDays} days`;
   const saved=await client.query<{id:string}>(`INSERT INTO drug_prescriptions(drug_id,patient_id,patient_name,prescribed_by,prescribed_quantity,prescribed_unit,quantity_base,dose,frequency,duration,notes,patient_status_at_prescription,workflow_status,payment_status,bill_amount_ngn,prescription_group_id,instruction,interval_hours,duration_days,dose_amount,dose_unit)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,[item.drugId,person.id,person.full_name,req.actor!.id,totalQuantity,item.doseUnit,totalBase,dose,frequency,duration,body.instruction,body.patientStatus,workflowStatus,paymentStatus,lineBill,groupId,body.instruction,item.intervalHours,item.durationDays,item.doseAmount,item.doseUnit]);
   created.push({id:saved.rows[0]!.id,drugId:item.drugId,billAmountNgn:lineBill,totalQuantity:String(totalQuantity),unit:item.doseUnit});
  }
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'drug.prescription_cart_submitted','patient',$2,$3)`,[req.actor!.id,person.id,JSON.stringify({groupId,patientStatus:body.patientStatus,itemCount:created.length,totalAmountNgn:created.reduce((sum,item)=>sum+Number(item.billAmountNgn),0),workflowStatus:body.patientStatus==='inpatient'?'awaiting_cashier':body.patientStatus==='emergency'?'pharmacy_queue':'checkout_pending'})]);await client.query('COMMIT');const workflowStatus=body.patientStatus==='inpatient'?'awaiting_cashier':body.patientStatus==='emergency'?'pharmacy_queue':'checkout_pending';await publishStaffNotification({eventType:'prescription.created',title:'Prescription submitted',message:`${req.actor!.full_name} submitted a ${created.length}-item prescription for ${person.full_name}.`,patientId:person.id,actorId:req.actor!.id,entityType:'prescription_group',entityId:groupId,targetPermissions:workflowStatus==='awaiting_cashier'?['prescriptions:approve','checkout:manage']:workflowStatus==='checkout_pending'?['checkout:read','checkout:payments:process','checkout:manage']:['prescriptions:dispense','drug_history:manage','medication_workflow:manage'],details:{patientName:person.full_name,itemCount:created.length,patientStatus:body.patientStatus,workflowStatus}}).catch(error=>console.error('Could not publish prescription notification',error));return res.status(201).json({groupId,workflowStatus,items:created});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.get('/medication-workflow',authenticate,requireAnyPermission(['prescriptions:read','checkout:manage','drugs:manage','drug_history:read','drug_history:manage','medication_workflow:read','medication_workflow:manage']),async(_req,res)=>res.json((await query(`SELECT p.id,p.patient_id,p.patient_name,p.patient_status_at_prescription,p.workflow_status,p.payment_status,p.bill_amount_ngn,
 d.name AS drug_name,d.strength,d.base_unit,p.prescribed_quantity,p.prescribed_unit,p.dose,p.frequency,p.duration,p.notes,p.prescribed_at,s.full_name AS prescribed_by
 FROM drug_prescriptions p JOIN drug_catalog d ON d.id=p.drug_id JOIN staff s ON s.id=p.prescribed_by
 WHERE p.workflow_status IN ('awaiting_cashier','pharmacy_queue','disapproved') ORDER BY p.prescribed_at DESC`,[])).rows));

router.post('/medication-workflow/:id/approve',authenticate,requireAnyPermission(['prescriptions:approve','checkout:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid prescription id'});const client=await pool.connect();
 try{await client.query('BEGIN');const result=await client.query<{workflow_status:string;patient_status_at_prescription:string;bill_amount_ngn:string;patient_id:string;patient_name:string;drug_name:string}>('SELECT dp.workflow_status,dp.patient_status_at_prescription,dp.bill_amount_ngn,dp.patient_id,p.full_name AS patient_name,d.name AS drug_name FROM drug_prescriptions dp JOIN patients p ON p.id=dp.patient_id JOIN drug_catalog d ON d.id=dp.drug_id WHERE dp.id=$1 FOR UPDATE OF dp',[id.data]);const p=result.rows[0];if(!p){await client.query('ROLLBACK');return res.status(404).json({error:'Prescription not found'})}if(p.patient_status_at_prescription==='emergency'||!['awaiting_cashier','disapproved'].includes(p.workflow_status)){await client.query('ROLLBACK');return res.status(409).json({error:'This prescription is not awaiting approval'})}
  await client.query(`UPDATE drug_prescriptions SET workflow_status='pharmacy_queue',payment_status='awaiting_payment',cashier_approved_by=$2,cashier_approved_at=now(),updated_at=now() WHERE id=$1`,[id.data,req.actor!.id]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'medication.cashier_approved','drug_prescription',$2,$3)`,[req.actor!.id,id.data,JSON.stringify({billAmountNgn:p.bill_amount_ngn,patientStatus:p.patient_status_at_prescription})]);await client.query('COMMIT');await publishStaffNotification({eventType:'prescription.pharmacy_queued',title:'Prescription ready for dispensing',message:`Cashier approved ${p.drug_name} for ${p.patient_name}.`,patientId:p.patient_id,actorId:req.actor!.id,entityType:'drug_prescription',entityId:id.data,targetPermissions:['prescriptions:dispense','drug_history:manage','medication_workflow:manage'],details:{patientName:p.patient_name,workflowStatus:'pharmacy_queue'}}).catch(error=>console.error('Could not publish pharmacy notification',error));return res.json({ok:true,workflowStatus:'pharmacy_queue',paymentStatus:'awaiting_payment'});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.post('/medication-workflow/:id/disapprove',authenticate,requireAnyPermission(['prescriptions:approve','checkout:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid prescription id'});
 const result=await query(`UPDATE drug_prescriptions SET workflow_status='disapproved',disapproved_by=$2,disapproved_at=now(),updated_at=now() WHERE id=$1 AND workflow_status='awaiting_cashier' RETURNING id,bill_amount_ngn`,[id.data,req.actor!.id]);
 if(!result.rows[0])return res.status(409).json({error:'This prescription is no longer waiting for cashier approval'});
 await audit(req.actor!.id,'medication.cashier_disapproved','drug_prescription',id.data,result.rows[0]);return res.json({ok:true,workflowStatus:'disapproved'});
});

router.post('/medication-workflow/:id/dispense',authenticate,requireAnyPermission(['prescriptions:dispense','drugs:manage','drug_history:manage','medication_workflow:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid prescription id'});const client=await pool.connect();
 try{await client.query('BEGIN');const found=await client.query<{drug_id:string;patient_name:string;quantity_base:string;workflow_status:string}>('SELECT drug_id,patient_name,quantity_base,workflow_status FROM drug_prescriptions WHERE id=$1 FOR UPDATE',[id.data]);const p=found.rows[0];if(!p){await client.query('ROLLBACK');return res.status(404).json({error:'Prescription not found'})}if(p.workflow_status!=='pharmacy_queue'){await client.query('ROLLBACK');return res.status(409).json({error:'Prescription is not in the pharmacy queue'})}
  let remaining=Number(p.quantity_base);const batches=await client.query<{id:string;remaining_quantity:string;sale_price_per_base:string;purchase_cost_per_base:string}>('SELECT id,remaining_quantity,sale_price_per_base,purchase_cost_per_base FROM drug_batches WHERE drug_id=$1 AND NOT is_demo AND expiry_date>=CURRENT_DATE AND remaining_quantity>0 ORDER BY expiry_date,created_at FOR UPDATE',[p.drug_id]);const available=batches.rows.reduce((sum,b)=>sum+Number(b.remaining_quantity),0);if(available+0.000001<remaining){await client.query('ROLLBACK');return res.status(409).json({error:`Insufficient unexpired stock. ${available} base units are available.`})}
  for(const batch of batches.rows){if(remaining<=0.000001)break;const qty=Math.min(remaining,Number(batch.remaining_quantity));const cost=(qty*Number(batch.purchase_cost_per_base)).toFixed(2);const revenue=(qty*Number(batch.sale_price_per_base)).toFixed(2);await client.query('UPDATE drug_batches SET remaining_quantity=remaining_quantity-$1,depleted_at=CASE WHEN remaining_quantity-$1<=0 THEN COALESCE(depleted_at,now()) ELSE depleted_at END WHERE id=$2',[qty,batch.id]);await client.query(`INSERT INTO drug_stock_movements(drug_id,batch_id,actor_id,movement_type,quantity_base,cost_amount,revenue_amount,profit_loss,currency_code,notes,patient_name,prescription_id) VALUES($1,$2,$3,'sale',$4,$5,$6,$7,'NGN','Dispensed from medication workflow',$8,$9)`,[p.drug_id,batch.id,req.actor!.id,qty,cost,revenue,(Number(revenue)-Number(cost)).toFixed(2),p.patient_name,id.data]);remaining-=qty}
  await client.query(`UPDATE drug_prescriptions SET workflow_status='dispensed',status='completed',dispensed_by=$2,dispensed_at=now(),updated_at=now() WHERE id=$1`,[id.data,req.actor!.id]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'medication.dispensed','drug_prescription',$2,'{}'::jsonb)`,[req.actor!.id,id.data]);await client.query('COMMIT');return res.json({ok:true,workflowStatus:'dispensed'});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.get('/checkout/medication-bills',authenticate,requireAnyPermission(['checkout:read','prescriptions:read','checkout:manage']),async(_req,res)=>res.json((await query(`SELECT p.id AS prescription_id,p.patient_name,p.patient_status_at_prescription,d.name AS drug_name,d.strength,p.prescribed_quantity,p.prescribed_unit,p.dose,p.frequency,p.duration,p.bill_amount_ngn,p.payment_status,p.prescribed_at,s.full_name AS prescribed_by
 FROM drug_prescriptions p JOIN drug_catalog d ON d.id=p.drug_id JOIN staff s ON s.id=p.prescribed_by WHERE p.payment_status='awaiting_payment' ORDER BY p.prescribed_at`,[])).rows));
router.post('/checkout/medication-bills/:id/pay',authenticate,requireAnyPermission(['checkout:payments:process','checkout:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);const body=validate(investigationPaymentSchema,req.body,res);if(!id.success)return res.status(400).json({error:'Invalid medication bill'});if(!body)return;const client=await pool.connect();try{await client.query('BEGIN');const result=await client.query<{bill_amount_ngn:string;payment_status:string}>('SELECT bill_amount_ngn,payment_status FROM drug_prescriptions WHERE id=$1 FOR UPDATE',[id.data]);const p=result.rows[0];if(!p){await client.query('ROLLBACK');return res.status(404).json({error:'Medication bill not found'})}if(p.payment_status!=='awaiting_payment'){await client.query('ROLLBACK');return res.status(409).json({error:'This medication bill is already closed'})}await client.query('INSERT INTO drug_prescription_payments(prescription_id,amount_ngn,payment_method,reference,received_by) VALUES($1,$2,$3,$4,$5)',[id.data,p.bill_amount_ngn,body.paymentMethod,body.reference,req.actor!.id]);const paid=await client.query<{workflow_status:string}>(`UPDATE drug_prescriptions SET payment_status='paid',workflow_status=CASE WHEN workflow_status='checkout_pending' THEN 'pharmacy_queue' ELSE workflow_status END,updated_at=now() WHERE id=$1 RETURNING workflow_status`,[id.data]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'medication.payment_confirmed','drug_prescription',$2,$3)`,[req.actor!.id,id.data,JSON.stringify({amountNgn:p.bill_amount_ngn,paymentMethod:body.paymentMethod,reference:body.reference,workflowStatus:paid.rows[0]?.workflow_status})]);await client.query('COMMIT');return res.json({ok:true,paymentStatus:'paid',workflowStatus:paid.rows[0]?.workflow_status});}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.post('/drugs/sales', authenticate, requirePermission('drugs:manage'), async (req, res) => {
  const body = validate(drugSaleSchema, req.body, res);
  if (!body) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ drug_id: string; drug_name: string; batch_number: string; expiry_date: string | null; remaining_quantity: string; factor_to_base: string; purchase_cost_per_base: string; sale_price_per_base: string }>(
      `SELECT d.id AS drug_id,d.name AS drug_name,b.batch_number,b.expiry_date::text AS expiry_date,b.remaining_quantity,
          u.factor_to_base,b.purchase_cost_per_base,b.sale_price_per_base
       FROM drug_batches b JOIN drug_catalog d ON d.id=b.drug_id
       JOIN drug_units u ON u.drug_id=d.id AND lower(u.unit_name)=lower($2)
       WHERE b.id=$1 AND NOT b.is_demo FOR UPDATE OF b`, [body.batchId, body.unitName],
    );
    const batch = result.rows[0];
    if (!batch) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Batch or measurement unit not found' }); }
    if (!batch.expiry_date) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Expiry is not recorded for this batch; verify it before sale' }); }
    if (batch.expiry_date < new Date().toISOString().slice(0, 10)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Expired stock cannot be sold' }); }
    const quantityBase = body.quantity * Number(batch.factor_to_base);
    if (quantityBase > Number(batch.remaining_quantity)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Sale quantity exceeds the amount left in this batch' }); }
    let prescriptionId:string|null=body.prescriptionId??null;
    let patientName=body.patientName;
    if(prescriptionId){
      if(!req.actor!.permissions.includes('*')&&!req.actor!.permissions.some(code=>code==='drug_history:read'||code==='drug_history:manage')){await client.query('ROLLBACK');return res.status(403).json({error:'Permission denied to view or link prescriptions'})}
      const prescription=await client.query<{id:string;patient_name:string;quantity_base:string;status:string}>(
        'SELECT id,patient_name,quantity_base,status FROM drug_prescriptions WHERE id=$1 AND drug_id=$2 FOR UPDATE',[prescriptionId,batch.drug_id]);
      if(!prescription.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Prescription not found for this drug'})}
      if(prescription.rows[0].status!=='active'){await client.query('ROLLBACK');return res.status(409).json({error:'This prescription is not active'})}
      const dispensed=await client.query<{quantity:string}>('SELECT COALESCE(sum(quantity_base),0) AS quantity FROM drug_stock_movements WHERE prescription_id=$1 AND movement_type=\'sale\'',[prescriptionId]);
      const remainingOnPrescription=Number(prescription.rows[0].quantity_base)-Number(dispensed.rows[0]?.quantity??0);
      if(quantityBase>remainingOnPrescription+0.000001){await client.query('ROLLBACK');return res.status(409).json({error:'Dispense quantity exceeds the unfilled prescription quantity'})}
      patientName=prescription.rows[0].patient_name;
    }
    const amounts = await client.query<{ cost: string; revenue: string; profit: string }>(
      `SELECT round($1::numeric*$2::numeric,2)::text AS cost,
          round($1::numeric*$3::numeric,2)::text AS revenue,
          round($1::numeric*($3::numeric-$2::numeric),2)::text AS profit`,
      [quantityBase, batch.purchase_cost_per_base, batch.sale_price_per_base],
    );
    const value = amounts.rows[0]!;
    await client.query(`UPDATE drug_batches SET remaining_quantity=remaining_quantity-$1,
      depleted_at=CASE WHEN remaining_quantity-$1<=0 THEN COALESCE(depleted_at,now()) ELSE depleted_at END WHERE id=$2`, [quantityBase, body.batchId]);
    await client.query(`INSERT INTO drug_stock_movements
        (drug_id,batch_id,actor_id,movement_type,quantity_base,cost_amount,revenue_amount,profit_loss,currency_code,notes,patient_name,prescription_id)
      VALUES ($1,$2,$3,'sale',$4,$5,$6,$7,'NGN',$8,$9,$10)`,
    [batch.drug_id, body.batchId, req.actor!.id, quantityBase, value.cost, value.revenue, value.profit, body.notes, patientName, prescriptionId]);
    if(prescriptionId){
      const dispensed=await client.query<{quantity:string}>('SELECT sum(quantity_base) AS quantity FROM drug_stock_movements WHERE prescription_id=$1 AND movement_type=\'sale\'',[prescriptionId]);
      await client.query(`UPDATE drug_prescriptions SET status=CASE WHEN $2::numeric>=quantity_base-0.000001 THEN 'completed' ELSE status END,
        workflow_status=CASE WHEN workflow_status='pharmacy_queue' AND $2::numeric>=quantity_base-0.000001 THEN 'dispensed' ELSE workflow_status END,
        dispensed_by=CASE WHEN workflow_status='pharmacy_queue' AND $2::numeric>=quantity_base-0.000001 THEN $3 ELSE dispensed_by END,
        dispensed_at=CASE WHEN workflow_status='pharmacy_queue' AND $2::numeric>=quantity_base-0.000001 THEN now() ELSE dispensed_at END,updated_at=now() WHERE id=$1`,[prescriptionId,dispensed.rows[0]?.quantity??0,req.actor!.id]);
    }
    await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
      VALUES ($1,'drug.sale_recorded','drug_batch',$2,$3)`,
    [req.actor!.id, body.batchId, JSON.stringify({ drug: batch.drug_name, batchNumber: batch.batch_number, quantity: body.quantity, unit: body.unitName, patientName, prescriptionId, revenue: value.revenue, profit: value.profit, currency: 'NGN' })]);
    await client.query('COMMIT');
    return res.status(201).json({ cost: value.cost, revenue: value.revenue, profit: value.profit, currency: 'NGN' });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.post('/drugs/writeoffs', authenticate, requirePermission('drugs:manage'), async (req, res) => {
  const body = validate(batchMovementSchema.extend({ reason: z.enum(['damaged', 'expired']) }), req.body, res);
  if (!body) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ drug_id: string; drug_name: string; batch_number: string; expiry_date: string | null; remaining_quantity: string; factor_to_base: string; purchase_cost_per_base: string }>(
      `SELECT d.id AS drug_id,d.name AS drug_name,b.batch_number,b.expiry_date::text AS expiry_date,b.remaining_quantity,
          u.factor_to_base,b.purchase_cost_per_base
       FROM drug_batches b JOIN drug_catalog d ON d.id=b.drug_id
       JOIN drug_units u ON u.drug_id=d.id AND lower(u.unit_name)=lower($2)
       WHERE b.id=$1 AND NOT b.is_demo FOR UPDATE OF b`, [body.batchId, body.unitName],
    );
    const batch = result.rows[0];
    if (!batch) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Batch or measurement unit not found' }); }
    if (body.reason === 'expired' && (!batch.expiry_date || batch.expiry_date >= new Date().toISOString().slice(0, 10))) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This batch has no verified past expiry date' }); }
    const quantityBase = body.quantity * Number(batch.factor_to_base);
    if (quantityBase > Number(batch.remaining_quantity)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Write-off quantity exceeds the amount left in this batch' }); }
    const loss = await client.query<{ amount: string }>('SELECT round($1::numeric*$2::numeric,2)::text AS amount', [quantityBase, batch.purchase_cost_per_base]);
    await client.query(`UPDATE drug_batches SET remaining_quantity=remaining_quantity-$1,
      depleted_at=CASE WHEN remaining_quantity-$1<=0 THEN COALESCE(depleted_at,now()) ELSE depleted_at END WHERE id=$2`, [quantityBase, body.batchId]);
    await client.query(`INSERT INTO drug_stock_movements
        (drug_id,batch_id,actor_id,movement_type,quantity_base,cost_amount,profit_loss,currency_code,notes)
      VALUES ($1,$2,$3,$4,$5,$6,-$6,'NGN',$7)`,
    [batch.drug_id, body.batchId, req.actor!.id, body.reason, quantityBase, loss.rows[0]!.amount, body.notes]);
    await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
      VALUES ($1,$2,'drug_batch',$3,$4)`,
    [req.actor!.id, body.reason === 'damaged' ? 'drug.damage_recorded' : 'drug.expired_written_off', body.batchId,
      JSON.stringify({ drug: batch.drug_name, batchNumber: batch.batch_number, quantity: body.quantity, unit: body.unitName, loss: loss.rows[0]!.amount, currency: 'NGN', notes: body.notes })]);
    await client.query('COMMIT');
    return res.status(201).json({ loss: loss.rows[0]!.amount, currency: 'NGN' });
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.get('/patients/:id/consumable-options',authenticate,requireAnyPermission(['consumables:read','consumable_requests:manage']),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const patient=await query('SELECT id FROM patients WHERE id=$1',[id.data]);if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});
 return res.json((await query(`SELECT c.id,c.name,c.description,c.base_unit,COALESCE(stock.available,0)::text AS available_quantity,COALESCE(prices.price,0)::text AS price_per_base,
  COALESCE((SELECT json_agg(json_build_object('name',u.unit_name,'factorToBase',u.factor_to_base) ORDER BY u.factor_to_base) FROM consumable_units u WHERE u.consumable_id=c.id),'[]'::json) AS units
  FROM consumable_catalog c LEFT JOIN (SELECT consumable_id,sum(remaining_quantity) AS available FROM consumable_batches GROUP BY consumable_id) stock ON stock.consumable_id=c.id
  LEFT JOIN (SELECT consumable_id,min(sale_price_per_base) AS price FROM consumable_batches WHERE remaining_quantity>0 GROUP BY consumable_id) prices ON prices.consumable_id=c.id
  WHERE COALESCE(stock.available,0)>0 ORDER BY c.name`,[])).rows);
});
router.get('/patients/:id/consumable-requests',authenticate,requireAnyPermission(['consumable_requests:read','consumable_requests:manage','checkout:read','checkout:manage','patients:billing:read','patients:billing:manage','finance:transactions:read','patients:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});return res.json((await query(`SELECT r.id,c.name AS consumable_name,r.quantity,r.unit_name,r.quantity_base,r.bill_amount_ngn,r.patient_status_at_request,r.workflow_status,r.payment_status,r.notes,r.created_at,s.full_name AS requested_by,pay.payment_method,pay.reference,pay.paid_at
 FROM patient_consumable_requests r JOIN consumable_catalog c ON c.id=r.consumable_id LEFT JOIN staff s ON s.id=r.requested_by LEFT JOIN patient_consumable_request_payments pay ON pay.request_id=r.id WHERE r.patient_id=$1 ORDER BY r.created_at DESC`,[id.data])).rows)});
router.post('/patients/:id/consumable-requests',authenticate,requireAnyPermission(['consumable_requests:manage']),async(req,res)=>{
 const patientId=idSchema.safeParse(req.params.id);const body=validate(z.object({notes:z.string().trim().max(500).default(''),items:z.array(z.object({consumableId:z.string().uuid(),quantity:z.number().positive().max(1000000),unitName:z.string().trim().min(1).max(32)})).min(1).max(100)}),req.body,res);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});if(!body)return;if(new Set(body.items.map(item=>item.consumableId)).size!==body.items.length)return res.status(400).json({error:'A consumable cannot be added more than once to the same request'});const client=await pool.connect();
 try{await client.query('BEGIN');const person=await client.query<{id:string;full_name:string;patient_status:'inpatient'|'outpatient'|'emergency'}>('SELECT id,full_name,patient_status FROM patients WHERE id=$1 FOR SHARE',[patientId.data]);if(!person.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}const patient=person.rows[0];const workflow=patient.patient_status==='inpatient'?'awaiting_cashier':patient.patient_status==='emergency'?'consumables_queue':'checkout_pending';const payment=patient.patient_status==='inpatient'?'not_billed':'awaiting_payment';const created=[] as {id:string;name:string;amountNgn:string}[];
  for(const item of body.items){const found=await client.query<{name:string;unit_id:string;factor:string;quantity:string;price:string}>(`SELECT c.name,u.id AS unit_id,u.factor_to_base::text AS factor,COALESCE(sum(b.remaining_quantity),0)::text AS quantity,COALESCE(min(b.sale_price_per_base) FILTER(WHERE b.remaining_quantity>0),0)::text AS price
   FROM consumable_catalog c JOIN consumable_units u ON u.consumable_id=c.id AND lower(u.unit_name)=lower($2) LEFT JOIN consumable_batches b ON b.consumable_id=c.id WHERE c.id=$1 GROUP BY c.id,u.id,u.factor_to_base`,[item.consumableId,item.unitName]);const stock=found.rows[0];if(!stock){await client.query('ROLLBACK');return res.status(400).json({error:'One selected consumable unit is unavailable'})}const quantityBase=item.quantity*Number(stock.factor);if(quantityBase>Number(stock.quantity)+0.000001){await client.query('ROLLBACK');return res.status(409).json({error:`Not enough ${stock.name} is available`})}const amount=(quantityBase*Number(stock.price)).toFixed(2);const saved=await client.query<{id:string}>(`INSERT INTO patient_consumable_requests(patient_id,consumable_id,requested_by,quantity,unit_name,quantity_base,bill_amount_ngn,patient_status_at_request,workflow_status,payment_status,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,[patient.id,item.consumableId,req.actor!.id,item.quantity,item.unitName,quantityBase,amount,patient.patient_status,workflow,payment,body.notes]);created.push({id:saved.rows[0]!.id,name:stock.name,amountNgn:amount})}
  await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'consumable.patient_request_created','patient',$2,$3)`,[req.actor!.id,patient.id,JSON.stringify({count:created.length,workflowStatus:workflow,patientStatus:patient.patient_status,requests:created})]);await client.query('COMMIT');await publishStaffNotification({eventType:'consumable.requested',title:'Consumables requested',message:`${req.actor!.full_name} requested ${created.length} consumable item${created.length===1?'':'s'} for ${patient.full_name}.`,patientId:patient.id,actorId:req.actor!.id,entityType:'patient_consumable_request',entityId:created[0]?.id??patient.id,targetPermissions:workflow==='awaiting_cashier'?['consumable_requests:approve','checkout:manage']:['consumable_requests:read','consumable_requests:approve','consumable_requests:issue','consumable_requests:process','consumables:manage'],details:{patientName:patient.full_name,itemCount:created.length,itemNames:created.map(item=>item.name),workflowStatus:workflow}}).catch(error=>console.error('Could not publish consumables notification',error));return res.status(201).json({workflowStatus:workflow,paymentStatus:payment,items:created});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});
router.get('/consumable-workflow',authenticate,requireAnyPermission(['consumable_requests:read','consumable_requests:approve','consumable_requests:issue','consumable_requests:process','consumables:manage']),async(req,res)=>{const section=req.query.section==='cashier'?'cashier':req.query.section==='disapproved'?'disapproved':'store';const statuses=section==='cashier'?['awaiting_cashier']:section==='disapproved'?['disapproved']:['consumables_queue'];return res.json((await query(`SELECT r.id,r.patient_id,p.full_name AS patient_name,p.patient_number,c.name AS consumable_name,c.base_unit,r.quantity,r.unit_name,r.quantity_base,r.bill_amount_ngn,r.patient_status_at_request,r.workflow_status,r.payment_status,r.notes,r.created_at,s.full_name AS requested_by
 FROM patient_consumable_requests r JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id LEFT JOIN staff s ON s.id=r.requested_by WHERE r.workflow_status=ANY($1::text[]) ORDER BY r.created_at`,[statuses])).rows)});
router.post('/consumable-workflow/:id/approve',authenticate,requireAnyPermission(['consumable_requests:approve','consumable_requests:process','checkout:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid consumable request'});const result=await query(`UPDATE patient_consumable_requests SET workflow_status='consumables_queue',payment_status='awaiting_payment',cashier_approved_by=$2,cashier_approved_at=now(),updated_at=now() WHERE id=$1 AND workflow_status IN ('awaiting_cashier','disapproved') RETURNING id,bill_amount_ngn,patient_status_at_request`,[id.data,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'This request is no longer awaiting approval'});const detail=(await query<{patient_id:string;patient_name:string;consumable_name:string}>('SELECT r.patient_id,p.full_name AS patient_name,c.name AS consumable_name FROM patient_consumable_requests r JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id WHERE r.id=$1',[id.data])).rows[0];await audit(req.actor!.id,'consumable.patient_request_approved','patient_consumable_request',id.data,result.rows[0]);if(detail)await publishStaffNotification({eventType:'consumable.pharmacy_queued',title:'Consumable request ready for issue',message:`Cashier approved ${detail.consumable_name} for ${detail.patient_name}.`,patientId:detail.patient_id,actorId:req.actor!.id,entityType:'patient_consumable_request',entityId:id.data,targetPermissions:['consumable_requests:issue','consumable_requests:process','consumables:manage'],details:{patientName:detail.patient_name,workflowStatus:'consumables_queue'}}).catch(error=>console.error('Could not publish consumable pharmacy notification',error));return res.json({ok:true,workflowStatus:'consumables_queue',paymentStatus:'awaiting_payment'})});
router.post('/consumable-workflow/:id/disapprove',authenticate,requireAnyPermission(['consumable_requests:approve','consumable_requests:process','checkout:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid consumable request'});const result=await query(`UPDATE patient_consumable_requests SET workflow_status='disapproved',disapproved_by=$2,disapproved_at=now(),updated_at=now() WHERE id=$1 AND workflow_status='awaiting_cashier' RETURNING id,bill_amount_ngn`,[id.data,req.actor!.id]);if(!result.rows[0])return res.status(409).json({error:'This request is no longer waiting for cashier approval'});await audit(req.actor!.id,'consumable.patient_request_disapproved','patient_consumable_request',id.data,result.rows[0]);return res.json({ok:true,workflowStatus:'disapproved'})});
router.post('/consumable-workflow/:id/issue',authenticate,requireAnyPermission(['consumable_requests:issue','consumable_requests:process','consumables:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid consumable request'});const client=await pool.connect();try{await client.query('BEGIN');const found=await client.query<{consumable_id:string;patient_name:string;quantity_base:string;workflow_status:string;name:string}>('SELECT r.consumable_id,p.full_name AS patient_name,r.quantity_base,r.workflow_status,c.name FROM patient_consumable_requests r JOIN patients p ON p.id=r.patient_id JOIN consumable_catalog c ON c.id=r.consumable_id WHERE r.id=$1 FOR UPDATE OF r',[id.data]);const request=found.rows[0];if(!request){await client.query('ROLLBACK');return res.status(404).json({error:'Consumable request not found'})}if(request.workflow_status!=='consumables_queue'){await client.query('ROLLBACK');return res.status(409).json({error:'This request is not in the consumables queue'})}let remaining=Number(request.quantity_base);const batches=await client.query<{id:string;remaining_quantity:string;purchase_cost_per_base:string;sale_price_per_base:string}>('SELECT id,remaining_quantity,purchase_cost_per_base,sale_price_per_base FROM consumable_batches WHERE consumable_id=$1 AND remaining_quantity>0 ORDER BY created_at FOR UPDATE',[request.consumable_id]);const available=batches.rows.reduce((sum,row)=>sum+Number(row.remaining_quantity),0);if(available+0.000001<remaining){await client.query('ROLLBACK');return res.status(409).json({error:`Insufficient stock. ${available} base units are available.`})}for(const batch of batches.rows){if(remaining<=0.000001)break;const amount=Math.min(remaining,Number(batch.remaining_quantity));await client.query('UPDATE consumable_batches SET remaining_quantity=remaining_quantity-$1 WHERE id=$2',[amount,batch.id]);await client.query(`INSERT INTO consumable_stock_movements(consumable_id,batch_id,actor_id,movement_type,quantity_base,notes) VALUES($1,$2,$3,'issued',$4,$5)`,[request.consumable_id,batch.id,req.actor!.id,amount,`Issued for ${request.patient_name} (request ${id.data})`]);remaining-=amount}await client.query(`UPDATE patient_consumable_requests SET workflow_status='issued',issued_by=$2,issued_at=now(),updated_at=now() WHERE id=$1`,[id.data,req.actor!.id]);await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'consumable.patient_request_issued','patient_consumable_request',$2,$3)`,[req.actor!.id,id.data,JSON.stringify({consumable:request.name,patientName:request.patient_name,quantityBase:request.quantity_base})]);await client.query('COMMIT');return res.json({ok:true,workflowStatus:'issued'})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}});

router.get('/patients/:id/utility-options',authenticate,requireAnyPermission(['utilities:read','utility_requests:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const patient=await query('SELECT id FROM patients WHERE id=$1',[id.data]);if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});return res.json((await query(`SELECT u.id,u.name,u.base_unit,u.purchase_cost_per_unit::text AS price_per_unit,
 COALESCE(sum(CASE WHEN m.movement_type='received' THEN m.quantity WHEN m.movement_type='used' THEN -m.quantity ELSE m.quantity END),0)::text AS available_quantity
 FROM utility_catalog u LEFT JOIN utility_stock_movements m ON m.utility_id=u.id GROUP BY u.id HAVING COALESCE(sum(CASE WHEN m.movement_type='received' THEN m.quantity WHEN m.movement_type='used' THEN -m.quantity ELSE m.quantity END),0)>0 ORDER BY u.name`)).rows)});
router.get('/patients/:id/utility-requests',authenticate,requireAnyPermission(['utility_requests:read','utility_requests:manage','checkout:read','checkout:manage','patients:billing:read','patients:billing:manage','finance:transactions:read','patients:manage']),async(req,res)=>{const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});return res.json((await query(`SELECT r.id,u.name AS utility_name,u.base_unit,r.quantity,r.bill_amount_ngn,r.patient_status_at_request,r.workflow_status,r.payment_status,r.notes,r.created_at,s.full_name AS requested_by,pay.payment_method,pay.reference,pay.paid_at FROM patient_utility_requests r JOIN utility_catalog u ON u.id=r.utility_id LEFT JOIN staff s ON s.id=r.requested_by LEFT JOIN patient_utility_request_payments pay ON pay.request_id=r.id WHERE r.patient_id=$1 ORDER BY r.created_at DESC`,[id.data])).rows)});
router.post('/patients/:id/utility-requests',authenticate,requireAnyPermission(['utility_requests:manage']),async(req,res)=>{const patientId=idSchema.safeParse(req.params.id);const body=validate(z.object({notes:z.string().trim().max(500).default(''),items:z.array(z.object({utilityId:z.string().uuid(),quantity:z.number().positive().max(1e12)})).min(1).max(100)}),req.body,res);if(!patientId.success)return res.status(400).json({error:'Invalid patient id'});if(!body)return;const client=await pool.connect();try{await client.query('BEGIN');const foundPatient=await client.query<{id:string;full_name:string;patient_status:'inpatient'|'outpatient'|'emergency'}>('SELECT id,full_name,patient_status FROM patients WHERE id=$1 FOR SHARE',[patientId.data]);const patient=foundPatient.rows[0];if(!patient){await client.query('ROLLBACK');return res.status(404).json({error:'Patient not found'})}const workflow='checkout_pending';const payment='awaiting_payment';const created=[] as {id:string;name:string;amountNgn:string}[];for(const item of body.items){const stock=await client.query<{name:string;base_unit:string;price:string;available:string}>(`SELECT u.name,u.base_unit,COALESCE(u.purchase_cost_per_unit,0)::text AS price,COALESCE(sum(CASE WHEN m.movement_type='received' THEN m.quantity WHEN m.movement_type='used' THEN -m.quantity ELSE m.quantity END),0)::text AS available FROM utility_catalog u LEFT JOIN utility_stock_movements m ON m.utility_id=u.id WHERE u.id=$1 GROUP BY u.id`,[item.utilityId]);const utility=stock.rows[0];if(!utility){await client.query('ROLLBACK');return res.status(400).json({error:'A selected utility is no longer available'})}if(item.quantity>Number(utility.available)+0.0005){await client.query('ROLLBACK');return res.status(409).json({error:`Not enough ${utility.name} is available`})}const amount=(item.quantity*Number(utility.price)).toFixed(2);const saved=await client.query<{id:string}>('INSERT INTO patient_utility_requests(patient_id,utility_id,requested_by,quantity,bill_amount_ngn,patient_status_at_request,workflow_status,payment_status,notes) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',[patient.id,item.utilityId,req.actor!.id,item.quantity,amount,patient.patient_status,workflow,payment,body.notes]);created.push({id:saved.rows[0]!.id,name:utility.name,amountNgn:amount})}await client.query(`INSERT INTO audit_events(actor_id,event_type,target_type,target_id,details) VALUES($1,'utility.patient_request_created','patient',$2,$3)`,[req.actor!.id,patient.id,JSON.stringify({count:created.length,workflowStatus:workflow,patientStatus:patient.patient_status,requests:created})]);await client.query('COMMIT');await publishStaffNotification({eventType:'utility.requested',title:'Utilities requested',message:`${req.actor!.full_name} requested ${created.length} utility item${created.length===1?'':'s'} for ${patient.full_name}.`,patientId:patient.id,actorId:req.actor!.id,entityType:'patient_utility_request',entityId:created[0]?.id??patient.id,targetPermissions:['checkout:read','checkout:payments:process','checkout:manage'],details:{patientName:patient.full_name,itemCount:created.length,itemNames:created.map(item=>item.name),workflowStatus:workflow}}).catch(error=>console.error('Could not publish utilities notification',error));return res.status(201).json({workflowStatus:workflow,paymentStatus:payment,items:created})}catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}});

router.get('/consumables', authenticate, requirePermission('consumables:read'), async (req, res) => {
  const search = String(req.query.q ?? '').trim().slice(0, 120);
  const status = String(req.query.status ?? 'all');
  if (!['all', 'in_stock', 'low_stock', 'out_of_stock'].includes(status)) {
    return res.status(400).json({ error: 'Unknown consumables filter' });
  }
  const result = await query(
    `WITH stock AS (
       SELECT consumable_id, COALESCE(sum(remaining_quantity),0) AS quantity
       FROM consumable_batches GROUP BY consumable_id
     )
     SELECT c.id AS consumable_id,c.name,c.description,c.base_unit,c.low_stock_threshold,
       COALESCE(s.quantity,0) AS quantity_on_hand,
       b.id AS batch_id,b.batch_number,b.quantity AS received_quantity,b.base_quantity,b.remaining_quantity,
       ru.unit_name AS received_unit,ru.factor_to_base AS received_factor,
       COALESCE((SELECT json_agg(json_build_object('name',u.unit_name,'factorToBase',u.factor_to_base)
         ORDER BY u.factor_to_base DESC) FROM consumable_units u WHERE u.consumable_id=c.id),'[]'::json) AS units
     FROM consumable_catalog c LEFT JOIN stock s ON s.consumable_id=c.id
     LEFT JOIN consumable_batches b ON b.consumable_id=c.id
     LEFT JOIN consumable_units ru ON ru.id=b.received_unit_id
     WHERE ($1='' OR c.name ILIKE '%'||$1||'%' OR c.description ILIKE '%'||$1||'%' OR b.batch_number ILIKE '%'||$1||'%')
       AND ($2='all' OR ($2='in_stock' AND COALESCE(s.quantity,0)>0)
         OR ($2='low_stock' AND c.low_stock_threshold>0 AND COALESCE(s.quantity,0)>0 AND COALESCE(s.quantity,0)<=c.low_stock_threshold)
         OR ($2='out_of_stock' AND COALESCE(s.quantity,0)=0))
     ORDER BY c.name,b.created_at DESC NULLS LAST LIMIT 500`, [search,status],
  );
  return res.json(result.rows);
});

router.get('/consumables/alerts', authenticate, requirePermission('consumables:read'), async (_req, res) => {
  const [lowStock,outOfStock] = await Promise.all([
    query(`SELECT c.id AS consumable_id,c.name,c.base_unit,c.low_stock_threshold,COALESCE(sum(b.remaining_quantity),0) AS quantity_on_hand
      FROM consumable_catalog c LEFT JOIN consumable_batches b ON b.consumable_id=c.id
      GROUP BY c.id HAVING c.low_stock_threshold>0 AND COALESCE(sum(b.remaining_quantity),0)>0
        AND COALESCE(sum(b.remaining_quantity),0)<=c.low_stock_threshold ORDER BY c.name`),
    query(`SELECT c.id AS consumable_id,c.name,c.base_unit FROM consumable_catalog c
      LEFT JOIN consumable_batches b ON b.consumable_id=c.id GROUP BY c.id
      HAVING COALESCE(sum(b.remaining_quantity),0)=0 ORDER BY c.name`),
  ]);
  return res.json({ lowStock: lowStock.rows, outOfStock: outOfStock.rows });
});

router.post('/consumables', authenticate, requirePermission('consumables:manage'), async (req, res) => {
  const body = validate(consumableSchema, req.body, res);
  if (!body) return;
  const unitDefinitions = [{ name: body.baseUnit, factorToBase: 1 }, ...(body.additionalUnits ?? [])];
  const unitNames = unitDefinitions.map((unit) => unit.name.toLocaleLowerCase());
  if (new Set(unitNames).size !== unitNames.length) return res.status(400).json({ error: 'Each measurement unit must be unique' });
  if (!unitNames.includes(body.receivedUnit.toLocaleLowerCase())) return res.status(400).json({ error: 'Select a received unit that has a conversion defined' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const saved = await client.query<{id:string}>(
      `INSERT INTO consumable_catalog (name,description,base_unit,low_stock_threshold)
       VALUES ($1,$2,$3,$4) ON CONFLICT (lower(name),lower(base_unit)) DO UPDATE
       SET description=EXCLUDED.description,low_stock_threshold=EXCLUDED.low_stock_threshold,updated_at=now() RETURNING id`,
      [body.name,body.description,body.baseUnit,body.lowStockThreshold],
    );
    const consumableId = saved.rows[0]!.id;
    for (const unit of unitDefinitions) {
      const result = await client.query<{id:string}>(
        `INSERT INTO consumable_units (consumable_id,unit_name,factor_to_base,is_base) VALUES ($1,$2,$3,$4)
         ON CONFLICT (consumable_id,lower(unit_name)) DO UPDATE SET factor_to_base=consumable_units.factor_to_base
           WHERE consumable_units.factor_to_base=EXCLUDED.factor_to_base RETURNING id`,
        [consumableId,unit.name,unit.factorToBase,unit.name.toLocaleLowerCase()===body.baseUnit.toLocaleLowerCase()],
      );
      if (!result.rows[0]) { const err = new Error(`The saved conversion for ${unit.name} does not match`); (err as Error & {code?:string}).code='UNIT_MISMATCH'; throw err; }
    }
    const received = await client.query<{id:string;factor_to_base:string}>(
      'SELECT id,factor_to_base FROM consumable_units WHERE consumable_id=$1 AND lower(unit_name)=lower($2)',[consumableId,body.receivedUnit],
    );
    const conversion = received.rows[0]!;
    const baseQuantity = body.batchQuantity*Number(conversion.factor_to_base);
    const batch = await client.query<{id:string}>(
      `INSERT INTO consumable_batches (consumable_id,batch_number,quantity,received_unit_id,base_quantity,remaining_quantity,created_by)
       VALUES ($1,$2,$3,$4,$5,$5,$6) RETURNING id`,
      [consumableId,body.batchNumber,body.batchQuantity,conversion.id,baseQuantity,req.actor!.id],
    );
    const batchId = batch.rows[0]!.id;
    await client.query(`INSERT INTO consumable_stock_movements (consumable_id,batch_id,actor_id,movement_type,quantity_base,notes)
      VALUES ($1,$2,$3,'received',$4,'Stock received')`,[consumableId,batchId,req.actor!.id,baseQuantity]);
    await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
      VALUES ($1,'consumable.batch_added','consumable_batch',$2,$3)`,
      [req.actor!.id,batchId,JSON.stringify({consumableId,name:body.name,batchNumber:body.batchNumber,quantity:body.batchQuantity,unit:body.receivedUnit,baseQuantity,baseUnit:body.baseUnit,lowStockThreshold:body.lowStockThreshold})]);
    await client.query('COMMIT');
    return res.status(201).json({id:batchId,message:'Consumable batch added'});
  } catch (error) {
    await client.query('ROLLBACK');
    if ((error as {code?:string}).code==='UNIT_MISMATCH') return res.status(409).json({error:(error as Error).message});
    if ((error as {code?:string}).code==='23505') return res.status(409).json({error:'That batch number already exists for this consumable'});
    throw error;
  } finally { client.release(); }
});
router.patch('/consumables/:id',authenticate,requirePermission('consumables:manage'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid consumable id'});
 const b=validate(consumableEditSchema,req.body,res);if(!b)return;
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  const catalog=await client.query('SELECT id FROM consumable_catalog WHERE id=$1 FOR UPDATE',[id.data]);
  if(!catalog.rowCount){await client.query('ROLLBACK');return res.status(404).json({error:'Consumable not found'})}
  let batchDetails:Record<string,unknown>={};
  if(b.batchId){
   const batch=await client.query<{id:string;batch_number:string;remaining_quantity:string;unit_id:string;unit_name:string;factor_to_base:string}>(
    `SELECT b.id,b.batch_number,b.remaining_quantity,u.id AS unit_id,u.unit_name,u.factor_to_base
     FROM consumable_batches b JOIN consumable_units u ON u.id=b.received_unit_id
     WHERE b.id=$1 AND b.consumable_id=$2 FOR UPDATE OF b`,[b.batchId,id.data]);
   if(!batch.rows[0]){await client.query('ROLLBACK');return res.status(404).json({error:'Consumable batch not found'})}
   const unit=await client.query<{id:string;factor_to_base:string}>('SELECT id,factor_to_base FROM consumable_units WHERE consumable_id=$1 AND lower(unit_name)=lower($2)',[id.data,b.receivedUnit]);
   if(!unit.rows[0]){await client.query('ROLLBACK');return res.status(400).json({error:'Select a measurement unit defined for this consumable'})}
   const duplicate=await client.query('SELECT 1 FROM consumable_batches WHERE consumable_id=$1 AND lower(batch_number)=lower($2) AND id<>$3',[id.data,b.batchNumber,b.batchId]);
   if(duplicate.rowCount){await client.query('ROLLBACK');return res.status(409).json({error:'That batch number already exists for this consumable'})}
   const receivedQuantity=Number(b.receivedQuantity.toFixed(3));
   const receivedFactor=Number(unit.rows[0].factor_to_base);
   const baseQuantity=receivedQuantity*receivedFactor;
   const remainingQuantity=b.remainingQuantity*receivedFactor;
   if(remainingQuantity>baseQuantity+0.000001){await client.query('ROLLBACK');return res.status(400).json({error:'Amount left in this batch cannot exceed its received quantity'})}
   const totals=await client.query<{total:string}>('SELECT COALESCE(sum(remaining_quantity),0) AS total FROM consumable_batches WHERE consumable_id=$1',[id.data]);
   const otherBatchStock=Number(totals.rows[0]?.total??0)-Number(batch.rows[0].remaining_quantity);
   if(Math.abs(otherBatchStock+remainingQuantity-b.totalOnHand)>0.001){await client.query('ROLLBACK');return res.status(400).json({error:'Total on hand must equal the amount left in this batch plus the amount left in other batches'})}
   await client.query(`UPDATE consumable_batches SET batch_number=$2,quantity=$3,received_unit_id=$4,base_quantity=$5,remaining_quantity=$6 WHERE id=$1`,[b.batchId,b.batchNumber,receivedQuantity,unit.rows[0].id,baseQuantity,remainingQuantity]);
   const difference=remainingQuantity-Number(batch.rows[0].remaining_quantity);
   if(Math.abs(difference)>0.000001)await client.query(`INSERT INTO consumable_stock_movements(consumable_id,batch_id,actor_id,movement_type,quantity_base,notes)
    VALUES($1,$2,$3,$4,$5,$6)`,[id.data,b.batchId,req.actor!.id,difference>0?'adjusted_in':'adjusted_out',Math.abs(difference),`Inventory edit changed the batch balance from ${batch.rows[0].remaining_quantity} to ${remainingQuantity} base units.`]);
   batchDetails={batchId:b.batchId,batchNumber:b.batchNumber,receivedQuantity,receivedUnit:b.receivedUnit,amountLeft:remainingQuantity,totalOnHand:b.totalOnHand};
  }else if(b.totalOnHand!==0||b.remainingQuantity!==0){
   await client.query('ROLLBACK');return res.status(400).json({error:'Add a batch before setting this consumable’s stock quantity'});
  }
  await client.query('UPDATE consumable_catalog SET name=$2,description=$3,low_stock_threshold=$4,updated_at=now() WHERE id=$1',[id.data,b.name,b.description,b.lowStockThreshold]);
  await client.query('COMMIT');
  await audit(req.actor!.id,'consumable.updated','consumable',id.data,{name:b.name,description:b.description,lowStockThreshold:b.lowStockThreshold,...batchDetails});
  return res.json({ok:true});
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
});

router.post('/consumables/adjustments', authenticate, requirePermission('consumables:manage'), async (req, res) => {
  const body = validate(batchMovementSchema.extend({ movementType:z.enum(['issued','damaged']) }),req.body,res);
  if (!body) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{consumable_id:string;name:string;batch_number:string;remaining_quantity:string;factor_to_base:string}>(
      `SELECT c.id AS consumable_id,c.name,b.batch_number,b.remaining_quantity,u.factor_to_base
       FROM consumable_batches b JOIN consumable_catalog c ON c.id=b.consumable_id
       JOIN consumable_units u ON u.consumable_id=c.id AND lower(u.unit_name)=lower($2)
       WHERE b.id=$1 FOR UPDATE OF b`,[body.batchId,body.unitName],
    );
    const batch = result.rows[0];
    if (!batch) { await client.query('ROLLBACK'); return res.status(404).json({error:'Batch or measurement unit not found'}); }
    const quantityBase=body.quantity*Number(batch.factor_to_base);
    if (quantityBase>Number(batch.remaining_quantity)) { await client.query('ROLLBACK'); return res.status(409).json({error:'Quantity exceeds the amount left in this batch'}); }
    await client.query('UPDATE consumable_batches SET remaining_quantity=remaining_quantity-$1 WHERE id=$2',[quantityBase,body.batchId]);
    await client.query(`INSERT INTO consumable_stock_movements (consumable_id,batch_id,actor_id,movement_type,quantity_base,notes)
      VALUES ($1,$2,$3,$4,$5,$6)`,[batch.consumable_id,body.batchId,req.actor!.id,body.movementType,quantityBase,body.notes]);
    const eventType=body.movementType==='issued'?'consumable.stock_issued':'consumable.stock_damaged';
    await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
      VALUES ($1,$2,'consumable_batch',$3,$4)`,[req.actor!.id,eventType,body.batchId,
      JSON.stringify({name:batch.name,batchNumber:batch.batch_number,quantity:body.quantity,unit:body.unitName,notes:body.notes})]);
    await client.query('COMMIT');
    return res.status(201).json({message:body.movementType==='issued'?'Consumables issued':'Damaged stock recorded'});
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
});

router.get('/consumables/:id/history', authenticate, requirePermission('consumables:read'), async (req, res) => {
  const id = idSchema.safeParse(req.params.id);
  if (!id.success) return res.status(400).json({ error: 'Invalid consumable ID' });
  const item = await query(`SELECT c.id,c.name,c.description,c.base_unit,c.low_stock_threshold,
      COALESCE(sum(b.remaining_quantity),0) AS quantity_on_hand
    FROM consumable_catalog c LEFT JOIN consumable_batches b ON b.consumable_id=c.id
    WHERE c.id=$1 GROUP BY c.id`, [id.data]);
  if (!item.rows[0]) return res.status(404).json({ error: 'Consumable not found' });
  const movements = await query(`SELECT m.id,m.batch_id,b.batch_number,m.movement_type,m.quantity_base,
      m.notes,m.occurred_at,s.full_name AS recorded_by,
      sum(CASE WHEN m.movement_type IN ('received','adjusted_in') THEN m.quantity_base ELSE -m.quantity_base END)
        OVER (PARTITION BY m.batch_id ORDER BY m.occurred_at,m.id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS batch_balance_after
    FROM consumable_stock_movements m JOIN consumable_batches b ON b.id=m.batch_id
    LEFT JOIN staff s ON s.id=m.actor_id WHERE m.consumable_id=$1
    ORDER BY m.occurred_at DESC,m.id DESC LIMIT 500`, [id.data]);
  return res.json({ consumable:item.rows[0], movements:movements.rows });
});

router.get('/consumables/audit', authenticate, requirePermission('consumables:read'), async (req, res) => {
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  const validDate = (value: string | null) => value === null || /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (!validDate(from) || !validDate(to)) return res.status(400).json({ error: 'Dates must use YYYY-MM-DD format' });
  const dateFilter = `m.occurred_at >= COALESCE($1::date,'-infinity'::date)
    AND m.occurred_at < COALESCE($2::date + INTERVAL '1 day','infinity'::timestamp)`;
  const [summary, mostIssued, movements, currentStock] = await Promise.all([
    query(`SELECT count(*) FILTER (WHERE movement_type='received')::int AS received_count,
        count(*) FILTER (WHERE movement_type='issued')::int AS issued_count,
        count(*) FILTER (WHERE movement_type='damaged')::int AS damaged_count,
        count(*) FILTER (WHERE movement_type IN ('adjusted_in','adjusted_out'))::int AS adjustment_count,
        count(*)::int AS movement_count
      FROM consumable_stock_movements m WHERE ${dateFilter}`,[from,to]),
    query(`SELECT c.id AS consumable_id,c.name,c.base_unit,COALESCE(sum(m.quantity_base),0) AS quantity_issued,count(*)::int AS issue_count
      FROM consumable_stock_movements m JOIN consumable_catalog c ON c.id=m.consumable_id
      WHERE m.movement_type='issued' AND ${dateFilter}
      GROUP BY c.id ORDER BY sum(m.quantity_base) DESC LIMIT 10`,[from,to]),
    query(`SELECT c.name,b.batch_number,c.base_unit,m.movement_type,m.quantity_base,m.notes,m.occurred_at,s.full_name AS recorded_by
      FROM consumable_stock_movements m JOIN consumable_catalog c ON c.id=m.consumable_id
      JOIN consumable_batches b ON b.id=m.batch_id LEFT JOIN staff s ON s.id=m.actor_id
      WHERE ${dateFilter} ORDER BY m.occurred_at DESC`,[from,to]),
    query(`SELECT c.id AS consumable_id,c.name,c.base_unit,c.low_stock_threshold,COALESCE(sum(b.remaining_quantity),0) AS quantity_on_hand
      FROM consumable_catalog c LEFT JOIN consumable_batches b ON b.consumable_id=c.id
      GROUP BY c.id ORDER BY c.name`),
  ]);
  return res.json({ range:{from,to},summary:summary.rows[0],mostIssued:mostIssued.rows,movements:movements.rows,currentStock:currentStock.rows });
});
