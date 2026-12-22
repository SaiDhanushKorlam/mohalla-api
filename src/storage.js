// File storage. Backblaze B2 (S3-compatible) by default; STORAGE_DRIVER=neon keeps files in
// the database instead, as the fallback once B2's free allowance runs out.
import crypto from 'node:crypto';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { q, one } from './db.js';

export const DRIVER = process.env.STORAGE_DRIVER === 'neon' ? 'neon' : 'b2';
export const MAX_BYTES = 5 * 1024 * 1024;
export const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

let s3;
function client() {
  if (!s3) {
    s3 = new S3Client({
      endpoint: process.env.B2_ENDPOINT,          // e.g. https://s3.us-west-004.backblazeb2.com
      region: process.env.B2_REGION,              // e.g. us-west-004
      credentials: { accessKeyId: process.env.B2_KEY_ID, secretAccessKey: process.env.B2_APP_KEY },
    });
  }
  return s3;
}

const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };

// Step 1: the app asks for somewhere to put a file.
export async function createUpload(ownerId, kind, contentType) {
  const key = `${kind}/${ownerId}/${crypto.randomUUID()}.${EXT[contentType]}`;
  const row = await one(
    'INSERT INTO uploads (owner_id, kind, object_key) VALUES ($1, $2, $3) RETURNING id', [ownerId, kind, key]);
  if (DRIVER === 'b2') {
    const url = await getSignedUrl(client(),
      new PutObjectCommand({ Bucket: process.env.B2_BUCKET, Key: key, ContentType: contentType }), { expiresIn: 300 });
    return { uploadId: row.id, method: 'PUT', url, headers: { 'Content-Type': contentType } };
  }
  return { uploadId: row.id, method: 'PUT', url: `/uploads/${row.id}/content`, headers: { 'Content-Type': contentType } };
}

// Neon driver only: the app sends the bytes to the API itself.
export async function putNeonContent(uploadId, ownerId, contentType, buf) {
  const up = await one('SELECT id FROM uploads WHERE id = $1 AND owner_id = $2', [uploadId, ownerId]);
  if (!up) return false;
  await q(`INSERT INTO blobs (upload_id, content_type, bytes) VALUES ($1, $2, $3)
           ON CONFLICT (upload_id) DO UPDATE SET content_type = EXCLUDED.content_type, bytes = EXCLUDED.bytes`,
    [uploadId, contentType, buf]);
  return true;
}

// A short-lived link to read a file back.
export async function readUrl(uploadId) {
  const up = await one('SELECT object_key FROM uploads WHERE id = $1', [uploadId]);
  if (!up) return null;
  if (DRIVER === 'b2') {
    return getSignedUrl(client(), new GetObjectCommand({ Bucket: process.env.B2_BUCKET, Key: up.object_key }), { expiresIn: 300 });
  }
  return `/uploads/${uploadId}/content`;
}

// A file the server itself creates (a verified selfie), stored with whichever driver is on.
export async function saveServerFile(ownerId, kind, contentType, buf) {
  const key = `${kind}/${ownerId}/${crypto.randomUUID()}.${EXT[contentType]}`;
  const row = await one('INSERT INTO uploads (owner_id, kind, object_key) VALUES ($1, $2, $3) RETURNING id', [ownerId, kind, key]);
  if (DRIVER === 'b2') {
    await client().send(new PutObjectCommand({ Bucket: process.env.B2_BUCKET, Key: key, ContentType: contentType, Body: buf }));
  } else {
    await putNeonContent(row.id, ownerId, contentType, buf);
  }
  return row.id;
}

export async function getNeonContent(uploadId) {
  return one('SELECT content_type, bytes FROM blobs WHERE upload_id = $1', [uploadId]);
}
