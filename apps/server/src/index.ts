import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { pool } from './db.js';
import { router } from './routes.js';

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(express.json({ limit: '1mb' }));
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

app.listen(config.port, config.host, () => {
  console.log(`Hospital server listening at http://${config.host}:${config.port}`);
});
