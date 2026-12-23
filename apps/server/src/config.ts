import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
dotenv.config({ path: process.env.CAREPOINT_ENV_PATH ?? path.join(projectRoot, '.env') });

const secret = process.env.JWT_SECRET;
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
if (!secret || secret.length < 32) throw new Error('JWT_SECRET must contain at least 32 characters');

export const config = {
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: secret,
  host: process.env.HOST ?? '127.0.0.1',
  port: Number(process.env.PORT ?? 3000),
  discoveryPort: Number(process.env.DISCOVERY_PORT ?? 32001),
  cookieSecure: process.env.COOKIE_SECURE === 'true',
  sessionCookieMaxAgeMs: 400 * 24 * 60 * 60 * 1000,
  cookieName: 'hospital_session',
};
