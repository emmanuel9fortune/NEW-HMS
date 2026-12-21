import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export type MediaFolder = 'scans' | 'staffs';

const extensionByMime: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function mediaDirectory(folder: MediaFolder) {
  const root = path.resolve(process.env.HOSPITAL_MEDIA_DIR?.trim() || path.join(os.homedir(), 'contents'));
  return path.join(root, folder);
}

export function isStoredMediaUrl(value: string, folder: MediaFolder) {
  return new RegExp(`^/api/media/${folder}/(?:scan|staff|img)_[a-zA-Z0-9_-]+\\.(?:jpg|jpeg|png|webp)$`, 'i').test(value);
}

export function storedMediaPath(folder: MediaFolder, filename: string) {
  if (!/^(?:scan|staff|img)_[a-zA-Z0-9_-]+\.(?:jpg|jpeg|png|webp)$/i.test(filename)) return null;
  return path.join(mediaDirectory(folder), filename);
}

export async function persistImageDataUrl(dataUrl: string, folder: MediaFolder) {
  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) throw new Error('The selected image is not a supported JPEG, PNG, or WebP file.');
  const mimeType = match[1]!;
  const bytes = Buffer.from(match[2]!, 'base64');
  if (bytes.length === 0 || bytes.length > 8_000_000) throw new Error('The image is empty or exceeds the upload limit.');
  const prefix = folder === 'scans' ? 'scan' : 'staff';
  const filename = `${prefix}_${randomUUID()}.${extensionByMime[mimeType]}`;
  await mkdir(mediaDirectory(folder), { recursive: true });
  await writeFile(path.join(mediaDirectory(folder), filename), bytes, { flag: 'wx' });
  return `/api/media/${folder}/${filename}`;
}
