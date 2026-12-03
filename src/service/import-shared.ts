// Shared by the workbench importer and its per-module importers, so those modules do not import the importer that calls them.
import { createDecipheriv } from 'node:crypto';

/** Run service-side operations as the selected service account when invoked by root. */
export function readerIdentity(owner: { uid: number; gid: number }, uid: number | undefined): { uid: number; gid: number } | Record<string, never> {
  return uid === 0 && owner.uid !== 0 ? { uid: owner.uid, gid: owner.gid } : {};
}

const DECRYPT_FAILED = 'decrypt_failed';
/**
 * The workbench's credential cipher (server/runtime/credentials.mjs): base64 of iv(12) + tag(16) + AES-256-GCM ciphertext
 * of a JSON value. Any failure is one fixed error, so nothing of the ciphertext or the plaintext reaches a message.
 */
export function decryptCredential(key: Buffer, blob: string): unknown {
  try {
    const buffer = Buffer.from(blob, 'base64');
    if (key.length !== 32 || buffer.length < 29) throw new Error(DECRYPT_FAILED);
    const decipher = createDecipheriv('aes-256-gcm', key, buffer.subarray(0, 12), { authTagLength: 16 });
    decipher.setAuthTag(buffer.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]).toString('utf8')) as unknown;
  } catch { throw new Error(DECRYPT_FAILED); }
}
