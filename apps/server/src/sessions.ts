import type { Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.js';

export function issueSession(res: Response, staffId: string, passkeyLookup: string) {
  const token = jwt.sign({ credential: passkeyLookup }, config.jwtSecret, {
    subject: staffId,
    expiresIn: `${config.tokenMinutes}m`,
  });
  res.cookie(config.cookieName, token, {
    httpOnly: true,
    signed: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    maxAge: config.tokenMinutes * 60_000,
    path: '/',
  });
}
