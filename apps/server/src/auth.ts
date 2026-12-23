import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';
import { issueSession, renewSessionCookie } from './sessions.js';

export type Actor = {
  id: string;
  full_name: string;
  department: string | null;
  photo_data_url: string | null;
  passkey_lookup: string;
  active: boolean;
  must_change_passkey: boolean;
  roles: string[];
  permissions: string[];
};

declare global {
  namespace Express {
    interface Request {
      actor?: Actor;
    }
  }
}

export async function authenticate(req: Request, res: Response, next: NextFunction) {
  const token = req.signedCookies?.[config.cookieName];
  if (typeof token !== 'string') return res.status(401).json({ error: 'Sign in required' });
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    if (typeof payload.sub !== 'string') throw new Error('Invalid subject');
    const result = await query<Actor>(
      `SELECT s.id, s.full_name, s.department,
         COALESCE(NULLIF(s.photo_data_url,''),CASE WHEN s.mongo_source_data->>'photo' ~* '^(img|staff)_[a-z0-9_-]+\.(jpg|jpeg|png|webp)$' THEN '/api/media/staffs/'||(s.mongo_source_data->>'photo') ELSE NULL END) AS photo_data_url,
         s.passkey_lookup, s.active, s.must_change_passkey,
         COALESCE(array_agg(DISTINCT r.name) FILTER (WHERE r.id IS NOT NULL), '{}') AS roles,
         COALESCE(array_agg(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
       FROM staff s
       LEFT JOIN staff_roles sr ON sr.staff_id = s.id
       LEFT JOIN roles r ON r.id = sr.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       WHERE s.id = $1
       GROUP BY s.id`,
      [payload.sub],
    );
    const actor = result.rows[0];
    if (!actor?.active || payload.credential !== actor.passkey_lookup) return res.status(401).json({ error: 'Sign in required' });
    req.actor = actor;
    if (typeof payload.exp === 'number') issueSession(res, actor.id, actor.passkey_lookup);
    else renewSessionCookie(res, token);
    return next();
  } catch {
    return res.status(401).json({ error: 'Sign in required' });
  }
}

export function requirePermission(code: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const actor = req.actor;
    if (!actor) return res.status(401).json({ error: 'Sign in required' });
    if (actor.must_change_passkey) {
      return res.status(403).json({ error: 'Generate your personal passkey before using this function' });
    }
    if (!actor.permissions.includes('*') && !actor.permissions.includes(code)) {
      return res.status(403).json({ error: 'Permission denied' });
    }
    return next();
  };
}

export function requireAnyPermission(codes: string[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    const actor = req.actor;
    if (!actor) return res.status(401).json({ error: 'Sign in required' });
    if (actor.must_change_passkey) return res.status(403).json({ error: 'Generate your personal passkey before using this function' });
    if (!actor.permissions.includes('*') && !codes.some((code) => actor.permissions.includes(code))) {
      return res.status(403).json({ error: 'Permission denied' });
    }
    return next();
  };
}
