import { Router } from 'express';
import argon2 from 'argon2';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { authenticate, requirePermission } from './auth.js';
import { audit } from './audit.js';
import { config } from './config.js';
import { pool, query } from './db.js';
import { permissionCatalog } from './permissions.js';
import { generatePasskey, hashPasskey, lookupPasskey } from './passkeys.js';
import { issueSession } from './sessions.js';

export const router = Router();
const loginLimiter = rateLimit({ windowMs: 10 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });
const loginSchema = z.object({ passkey: z.string().trim().regex(/^[A-Za-z0-9_-]{24}$/, 'Enter the 24-character passkey') });
const createStaffSchema = z.object({
  fullName: z.string().trim().min(1).max(160),
});
const roleSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(300).default(''),
  permissionCodes: z.array(z.string()).default([]),
});
const permissionSchema = z.object({ permissionCodes: z.array(z.string()) });
const staffUpdateSchema = z.object({ fullName: z.string().trim().min(1).max(160).optional(), active: z.boolean().optional() });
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
const financeEntrySchema = z.object({ entryType:z.enum(['utility_bill','service_fee']),category:z.string().trim().min(2).max(80),description:z.string().trim().max(300).default(''),amount:z.coerce.number().nonnegative().max(1_000_000_000_000),status:z.enum(['recorded','paid','waived']).default('recorded'),referenceNumber:z.string().trim().max(100).default(''),periodStart:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),periodEnd:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')) });
const patientSchema=z.object({fullName:z.string().trim().min(1).max(180),patientNumber:z.string().trim().min(2).max(32),dateOfBirth:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().or(z.literal('')),sex:z.string().trim().max(24).default(''),phone:z.string().trim().max(40).default('')});
const serviceSchema=z.object({name:z.string().trim().min(2).max(120),billingUnit:z.enum(['hour','day','use','flat']),rateNgn:z.coerce.number().nonnegative().max(1_000_000_000)});
const chargeSchema=z.object({patientId:z.string().uuid(),serviceId:z.string().uuid(),quantity:z.coerce.number().positive().max(100000),serviceStart:z.string().datetime().optional(),serviceEnd:z.string().datetime().optional(),notes:z.string().trim().max(500).default('')});
const utilityItemSchema=z.object({name:z.string().trim().min(1).max(120),baseUnit:z.string().trim().min(1).max(32),initialQuantity:z.coerce.number().nonnegative().max(1e12).default(0),lowStockLimit:z.coerce.number().nonnegative().max(1e12).default(0),purchaseCostPerUnit:z.number().nonnegative().nullable().optional()});
const utilityMovementSchema=z.object({utilityId:z.string().uuid(),movementType:z.enum(['received','used']),quantity:z.coerce.number().positive().max(1e12),notes:z.string().trim().max(500).default('')});

function safeUser(actor: NonNullable<Express.Request['actor']>) {
  return {
    id: actor.id,
    fullName: actor.full_name,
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

router.get('/admin/permissions', authenticate, requirePermission('roles:manage'), (_req, res) => {
  return res.json(Object.entries(permissionCatalog).map(([code, description]) => ({ code, description })));
});

router.get('/finance/entries', authenticate, requirePermission('finance:read'), async (_req,res) => {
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
router.post('/finance/entries', authenticate, requirePermission('finance:manage'), async (req,res) => {
  const body=validate(financeEntrySchema,req.body,res); if(!body)return;
  const result=await query(`INSERT INTO finance_entries(entry_type,category,description,amount,status,reference_number,period_start,period_end,recorded_by)
    VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,'')::date,NULLIF($8,'')::date,$9) RETURNING *`,
    [body.entryType,body.category,body.description,body.amount,body.status,body.referenceNumber,body.periodStart??'',body.periodEnd??'',req.actor!.id]);
  const entry=result.rows[0]!;
  await audit(req.actor!.id,body.entryType==='utility_bill'?'finance.utility_recorded':'finance.fee_recorded','finance_entry',entry.id,{category:body.category,amount:body.amount,currency:'NGN'});
  return res.status(201).json(entry);
});

router.get('/patients',authenticate,requirePermission('patients:read'),async(req,res)=>{
 const q=String(req.query.q??'').trim().slice(0,100);
 const result=await query(`SELECT p.*,COALESCE(sum(c.amount_ngn),0) AS total_charges FROM patients p LEFT JOIN patient_charges c ON c.patient_id=p.id
 WHERE $1='' OR p.full_name ILIKE '%'||$1||'%' OR p.patient_number ILIKE '%'||$1||'%' OR p.phone ILIKE '%'||$1||'%' GROUP BY p.id ORDER BY p.created_at DESC`,[q]); return res.json(result.rows);
});
router.post('/patients',authenticate,requirePermission('patients:manage'),async(req,res)=>{
 const b=validate(patientSchema,req.body,res);if(!b)return;
 const r=await query(`INSERT INTO patients(patient_number,full_name,date_of_birth,sex,phone) VALUES($1,$2,NULLIF($3,'')::date,$4,$5) RETURNING *`,[b.patientNumber,b.fullName,b.dateOfBirth??'',b.sex,b.phone]);
 await audit(req.actor!.id,'patient.registered','patient',r.rows[0]!.id,{patientNumber:b.patientNumber});return res.status(201).json(r.rows[0]);
});
router.get('/patients/:id/charges',authenticate,requirePermission('patients:read'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});
 const [patient,charges,services]=await Promise.all([query('SELECT * FROM patients WHERE id=$1',[id.data]),query(`SELECT c.*,s.name AS service_name,s.billing_unit FROM patient_charges c JOIN billable_services s ON s.id=c.service_id WHERE c.patient_id=$1 ORDER BY c.created_at DESC`,[id.data]),query('SELECT * FROM billable_services WHERE active=true ORDER BY name')]);
 if(!patient.rows[0])return res.status(404).json({error:'Patient not found'});return res.json({patient:patient.rows[0],charges:charges.rows,services:services.rows});
});
router.post('/patients/:id/charges',authenticate,requirePermission('patients:manage'),async(req,res)=>{
 const id=idSchema.safeParse(req.params.id);if(!id.success)return res.status(400).json({error:'Invalid patient id'});const b=validate(chargeSchema.omit({patientId:true}),{...req.body,patientId:id.data},res);if(!b)return;
 const r=await query(`INSERT INTO patient_charges(patient_id,service_id,quantity,rate_ngn,amount_ngn,service_start,service_end,notes,recorded_by)
 SELECT $1,s.id,$2,s.rate_ngn,round($2*s.rate_ngn,2),$3::timestamptz,$4::timestamptz,$5,$6 FROM billable_services s WHERE s.id=$7 AND s.active=true RETURNING *`,[id.data,b.quantity,b.serviceStart??null,b.serviceEnd??null,b.notes,req.actor!.id,b.serviceId]);
 if(!r.rows[0])return res.status(404).json({error:'Billable service not found'});await audit(req.actor!.id,'patient.charge_added','patient',id.data,{serviceId:b.serviceId,quantity:b.quantity,amount:r.rows[0].amount_ngn});return res.status(201).json(r.rows[0]);
});
router.get('/billable-services',authenticate,requirePermission('patients:read'),async(_req,res)=>res.json((await query('SELECT * FROM billable_services WHERE active=true ORDER BY name')).rows));
router.post('/billable-services',authenticate,requirePermission('patients:manage'),async(req,res)=>{const b=validate(serviceSchema,req.body,res);if(!b)return;const r=await query('INSERT INTO billable_services(name,billing_unit,rate_ngn) VALUES($1,$2,$3) RETURNING *',[b.name,b.billingUnit,b.rateNgn]);return res.status(201).json(r.rows[0]);});

router.get('/admin/staff', authenticate, requirePermission('staff:read'), async (_req, res) => {
  const result = await query(
    `SELECT s.id, s.full_name AS "fullName", s.active,
       s.must_change_passkey AS "mustChangePasskey",
       COALESCE(array_agg(DISTINCT r.name) FILTER (WHERE r.id IS NOT NULL), '{}') AS roles
     FROM staff s LEFT JOIN staff_roles sr ON sr.staff_id = s.id
     LEFT JOIN roles r ON r.id = sr.role_id GROUP BY s.id ORDER BY s.full_name`,
  );
  return res.json(result.rows);
});

router.post('/admin/staff', authenticate, requirePermission('staff:create'), async (req, res) => {
  const body = validate(createStaffSchema, req.body, res);
  if (!body) return;
  const id = crypto.randomUUID();
  const passkey = generatePasskey();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO staff (id, full_name, passkey_lookup, passkey_hash, active, must_change_passkey)
       VALUES ($1, $2, $3, $4, true, true)`,
      [id, body.fullName, passkey.lookup, await hashPasskey(passkey.value)],
    );
    await client.query('INSERT INTO audit_events (actor_id, event_type, target_type, target_id) VALUES ($1, $2, $3, $4)',
      [req.actor!.id, 'staff.created', 'staff', id]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  return res.status(201).json({ id, fullName: body.fullName, active: true, roles: [], mustChangePasskey: true, passkey: passkey.value });
});

router.post('/admin/staff/:id/reset-passkey', authenticate, requirePermission('staff:update'), async (req, res) => {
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
  await query('UPDATE staff SET full_name = COALESCE($1, full_name), active = COALESCE($2, active), updated_at = now() WHERE id = $3', [body.fullName ?? null, body.active ?? null, params.data]);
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

router.post('/drugs/sales', authenticate, requirePermission('drugs:manage'), async (req, res) => {
  const body = validate(batchMovementSchema, req.body, res);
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
    const amounts = await client.query<{ cost: string; revenue: string; profit: string }>(
      `SELECT round($1::numeric*$2::numeric,2)::text AS cost,
          round($1::numeric*$3::numeric,2)::text AS revenue,
          round($1::numeric*($3::numeric-$2::numeric),2)::text AS profit`,
      [quantityBase, batch.purchase_cost_per_base, batch.sale_price_per_base],
    );
    const value = amounts.rows[0]!;
    await client.query('UPDATE drug_batches SET remaining_quantity=remaining_quantity-$1 WHERE id=$2', [quantityBase, body.batchId]);
    await client.query(`INSERT INTO drug_stock_movements
        (drug_id,batch_id,actor_id,movement_type,quantity_base,cost_amount,revenue_amount,profit_loss,currency_code,notes)
      VALUES ($1,$2,$3,'sale',$4,$5,$6,$7,'NGN',$8)`,
    [batch.drug_id, body.batchId, req.actor!.id, quantityBase, value.cost, value.revenue, value.profit, body.notes]);
    await client.query(`INSERT INTO audit_events (actor_id,event_type,target_type,target_id,details)
      VALUES ($1,'drug.sale_recorded','drug_batch',$2,$3)`,
    [req.actor!.id, body.batchId, JSON.stringify({ drug: batch.drug_name, batchNumber: batch.batch_number, quantity: body.quantity, unit: body.unitName, revenue: value.revenue, profit: value.profit, currency: 'NGN' })]);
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
    await client.query('UPDATE drug_batches SET remaining_quantity=remaining_quantity-$1 WHERE id=$2', [quantityBase, body.batchId]);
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
