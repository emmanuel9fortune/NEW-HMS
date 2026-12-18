import 'dotenv/config';
import argon2 from 'argon2';
import { input } from '@inquirer/prompts';
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { permissionCatalog } from '../apps/server/src/permissions.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');
const fullName = (await input({ message: 'Super-admin full name:' })).trim();
if (!fullName) throw new Error('Super-admin name is required.');
const passkey = randomBytes(18).toString('base64url');
const passkeyLookup = createHash('sha256').update(passkey).digest('hex');

const pool = new pg.Pool({ connectionString });
const client = await pool.connect();
try {
  await client.query('BEGIN');
  const count = await client.query('SELECT count(*)::int AS count FROM staff');
  if (count.rows[0].count > 0) throw new Error('Staff accounts already exist. Initial bootstrap is disabled.');
  const permissionCodes = { '*': 'Full system access', ...permissionCatalog };
  for (const [code, description] of Object.entries(permissionCodes)) {
    await client.query('INSERT INTO permissions (code, description) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING', [code, description]);
  }
  const role = await client.query(
    `INSERT INTO roles (name, description, system_role) VALUES ('Super Admin', 'Full system administration', true) RETURNING id`,
  );
  await client.query('INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions', [role.rows[0].id]);
  const staff = await client.query(
    'INSERT INTO staff (full_name, passkey_lookup, passkey_hash) VALUES ($1, $2, $3) RETURNING id',
    [fullName, passkeyLookup, await argon2.hash(passkey)],
  );
  await client.query('INSERT INTO staff_roles (staff_id, role_id) VALUES ($1, $2)', [staff.rows[0].id, role.rows[0].id]);
  await client.query('INSERT INTO audit_events (actor_id, event_type, target_type, target_id) VALUES ($1, $2, $3, $4)', [staff.rows[0].id, 'system.bootstrap', 'staff', staff.rows[0].id]);
  await client.query('COMMIT');
  console.log('\nInitial super admin created. Save this passkey; it is shown only once:\n');
  console.log(`  ${passkey}\n`);
  console.log('Use this passkey to sign in. If lost, run npm run reset:superadmin on this computer.');
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  client.release();
  await pool.end();
}
