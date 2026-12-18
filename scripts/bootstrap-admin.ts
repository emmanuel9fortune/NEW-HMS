import 'dotenv/config';
import { input } from '@inquirer/prompts';
import { ensureSuperAdminProfile } from '../apps/server/src/super-admin-bootstrap.js';
import { pool } from '../apps/server/src/db.js';

try {
  const fullName = (await input({ message: 'Super-admin full name:' })).trim();
  if (!fullName) throw new Error('Super-admin name is required.');

  const result = await ensureSuperAdminProfile({ fullName });
  if (!result.created) {
    console.log(`A Super Admin profile already exists (${result.fullName}); no account or passkey was changed.`);
  } else if (result.generatedPasskey) {
    console.log('\nInitial Super Admin created. Save this passkey; it is shown only once:\n');
    console.log(`  ${result.generatedPasskey}\n`);
  } else {
    console.log('Initial Super Admin created using SUPER_ADMIN_PASSKEY from the environment.');
  }
} finally {
  await pool.end();
}
