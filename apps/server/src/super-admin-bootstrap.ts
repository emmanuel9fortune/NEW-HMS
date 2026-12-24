import { pool } from './db.js';
import { permissionCatalog } from './permissions.js';
import { generatePasskey, hashPasskey, lookupPasskey } from './passkeys.js';

export type SuperAdminBootstrapResult = {
  created: boolean;
  fullName: string;
  generatedPasskey?: string;
};

function validateConfiguredPasskey(value: string): string {
  const passkey = value.trim();
  if (passkey.length < 4 || passkey.length > 256 || !/^[A-Za-z0-9_-]+$/.test(passkey)) {
    throw new Error('SUPER_ADMIN_PASSKEY must be 4–256 letters, numbers, underscores, or hyphens.');
  }
  return passkey;
}

/** Ensure startup has exactly one initial Super Admin without changing an existing profile. */
export async function ensureSuperAdminProfile(options: { fullName?: string; passkey?: string } = {}): Promise<SuperAdminBootstrapResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hospital.super_admin.bootstrap'))");

    // Keep permission rows in sync with the application catalog on every startup,
    // including when the existing Super Admin profile skips account creation.
    const permissionCodes = { '*': 'Full system access', ...permissionCatalog };
    for (const [code, description] of Object.entries(permissionCodes)) {
      await client.query('INSERT INTO permissions (code, description) VALUES ($1, $2) ON CONFLICT (code) DO UPDATE SET description = EXCLUDED.description', [code, description]);
    }

    const existing = await client.query<{ full_name: string }>(
      `SELECT s.full_name
       FROM staff s
       JOIN staff_roles sr ON sr.staff_id = s.id
       JOIN roles r ON r.id = sr.role_id
       WHERE lower(r.name) = 'super admin'
       ORDER BY s.created_at
       LIMIT 1`,
    );
    if (existing.rows[0]) {
      await client.query('COMMIT');
      return { created: false, fullName: existing.rows[0].full_name };
    }

    const fullName = (options.fullName ?? process.env.SUPER_ADMIN_NAME ?? 'Super Admin').trim().slice(0, 160);
    if (!fullName) throw new Error('Super-admin name is required. Set SUPER_ADMIN_NAME before starting the server.');
    const suppliedPasskey = options.passkey ?? process.env.SUPER_ADMIN_PASSKEY;
    const generated = suppliedPasskey ? undefined : generatePasskey();
    const passkey = suppliedPasskey ? validateConfiguredPasskey(suppliedPasskey) : generated!.value;
    const passkeyLookup = lookupPasskey(passkey);

    const role = await client.query<{ id: string }>(
      `INSERT INTO roles (name, description, system_role)
       VALUES ('Super Admin', 'Full system administration', true)
       ON CONFLICT (name) DO UPDATE SET system_role = true
       RETURNING id`,
    );
    await client.query(
      'INSERT INTO role_permissions (role_id, permission_id) SELECT $1, id FROM permissions ON CONFLICT DO NOTHING',
      [role.rows[0]!.id],
    );

    const staff = await client.query<{ id: string }>(
      'INSERT INTO staff (full_name, passkey_lookup, passkey_hash) VALUES ($1, $2, $3) RETURNING id',
      [fullName, passkeyLookup, await hashPasskey(passkey)],
    );
    await client.query('INSERT INTO staff_roles (staff_id, role_id) VALUES ($1, $2)', [staff.rows[0]!.id, role.rows[0]!.id]);
    await client.query(
      `INSERT INTO audit_events (actor_id, event_type, target_type, target_id, details)
       VALUES ($1::uuid, 'system.bootstrap', 'staff', $2::text, $3::jsonb)`,
      [staff.rows[0]!.id, staff.rows[0]!.id, JSON.stringify({ source: 'server_startup' })],
    );
    await client.query('COMMIT');
    return { created: true, fullName, ...(generated ? { generatedPasskey: generated.value } : {}) };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
