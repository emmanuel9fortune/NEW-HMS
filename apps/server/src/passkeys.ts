import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';

export function generatePasskey() {
  const value = randomBytes(18).toString('base64url');
  return { value, lookup: createHash('sha256').update(value).digest('hex') };
}

export function lookupPasskey(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function hashPasskey(value: string) {
  return argon2.hash(value);
}
