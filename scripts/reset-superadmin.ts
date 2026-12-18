import 'dotenv/config';
import { select } from '@inquirer/prompts';
import { pool } from '../apps/server/src/db.js';
import { generatePasskey, hashPasskey } from '../apps/server/src/passkeys.js';

const admins = await pool.query<{ id: string; full_name: string }>(
  `SELECT DISTINCT s.id, s.full_name FROM staff s JOIN staff_roles sr ON sr.staff_id = s.id
   JOIN roles r ON r.id = sr.role_id WHERE r.system_role = true AND s.active = true ORDER BY s.full_name`,
);
if (admins.rowCount === 0) {
  await pool.end();
  throw new Error('No active super admin found.');
}
try {
  const id = await select({
    message: 'Choose the super admin whose passkey should be reset:',
    choices: admins.rows.map((admin) => ({ name: `${admin.full_name} (${admin.id.slice(0, 8)})`, value: admin.id })),
  });
  const passkey = generatePasskey();
  await pool.query(
    'UPDATE staff SET passkey_lookup = $1, passkey_hash = $2, must_change_passkey = true, updated_at = now() WHERE id = $3',
    [passkey.lookup, await hashPasskey(passkey.value), id],
  );
  await pool.query(
    `INSERT INTO audit_events (actor_id, event_type, target_type, target_id, details)
     VALUES (NULL, 'system.superadmin_passkey_recovery', 'staff', $1, '{"source":"local_console"}'::jsonb)`,
    [id],
  );
  console.log('\nPasskey reset. Save this code; it is shown only once:\n');
  console.log(`  ${passkey.value}\n`);
} finally {
  await pool.end();
}
