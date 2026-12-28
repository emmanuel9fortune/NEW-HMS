import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { pool } from './db.js';
import { router } from './routes.js';
import { ensureSuperAdminProfile } from './super-admin-bootstrap.js';
import { startServerDiscovery } from './discovery.js';

const app = express();
app.disable('x-powered-by');
// Carepoint is served over plain HTTP on a private LAN. The Helmet default
// upgrade-insecure-requests directive makes some mobile browsers request the
// same-origin JS/CSS bundles over HTTPS, where this server has no TLS listener.
app.use(helmet({ contentSecurityPolicy: { directives: { upgradeInsecureRequests: null } } }));
app.use(express.json({ limit: '10mb' }));
app.use(cookieParser(config.jwtSecret));

app.get('/healthz', (_req, res) => res.json({ status: 'ok' }));
app.get('/readyz', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    return res.json({ status: 'ready', database: 'available' });
  } catch {
    return res.status(503).json({ status: 'unavailable', database: 'unavailable' });
  }
});

app.use('/api', router);

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const webDist = path.join(projectRoot, 'apps/web/dist');
app.use(express.static(webDist));
app.get('/{*path}', (_req, res) => res.sendFile(path.join(webDist, 'index.html')));

app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('Request failed', error);
  return res.status(500).json({ error: 'Internal server error' });
});

async function startServer() {
  const admin = await ensureSuperAdminProfile();
  if (admin.created) {
    console.log(`Initial Super Admin profile created for ${admin.fullName}.`);
    if (admin.generatedPasskey) {
      console.log('Save this one-time Super Admin passkey; it is shown only during this startup:');
      console.log(admin.generatedPasskey);
    } else {
      console.log('Super Admin passkey was read from SUPER_ADMIN_PASSKEY.');
    }
  } else {
    console.log(`Super Admin profile already exists (${admin.fullName}); startup bootstrap skipped.`);
  }

  app.listen(config.port, config.host, () => {
    console.log(`Hospital server listening at http://${config.host}:${config.port}`);
  });
  startServerDiscovery(config.port, config.discoveryPort);
}

startServer().catch(async (error: unknown) => {
  console.error('Server startup stopped because the Super Admin bootstrap check failed.', error);
  await pool.end();
  process.exitCode = 1;
});
