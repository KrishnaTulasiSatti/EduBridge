import crypto from 'node:crypto';
import {
  canonicalJson,
  ED25519_SPKI_PREFIX_HEX,
  rootKeyIdFromFingerprint,
  type KeyCertificate,
  type RootKeyInfo,
} from '@eduvault/shared';
import { env } from '../../config/env';

/**
 * Public-key helpers. EduVault never creates or stores private keys:
 * - each college creates its key in its own browser and keeps the private key in a password-protected file;
 * - the root key that certifies college keys is kept offline by the EduVault administrator.
 * The server only checks signatures with public keys.
 */

export const sha256Hex = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/** Raw 32-byte Ed25519 public key (base64url) → Node public key. Throws if it is not a valid key. */
export function publicKeyFromRaw(raw: string) {
  const bytes = Buffer.from(raw, 'base64url');
  if (bytes.length !== 32) throw new Error('An Ed25519 public key is 32 bytes');
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from(ED25519_SPKI_PREFIX_HEX, 'hex'), bytes]), format: 'der', type: 'spki' });
}

export const pemFromRaw = (raw: string) => publicKeyFromRaw(raw).export({ type: 'spki', format: 'pem' }).toString();

/** Node public key / PEM → raw 32-byte key (base64url). */
export function rawFromPem(pem: string) {
  const der = crypto.createPublicKey(pem).export({ type: 'spki', format: 'der' });
  return der.subarray(der.length - 32).toString('base64url');
}

/** SHA-256 of the DER public key, shown as 8 groups of 4 hex characters. */
export function fingerprintOf(publicKeyPem: string) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  const hex = crypto.createHash('sha256').update(der).digest('hex').slice(0, 32).toUpperCase();
  return hex.match(/.{4}/g)!.join(' ');
}

/** Checks an Ed25519 signature (base64). Never throws. */
export function verifySignature(rawPublicKey: string, message: Buffer, signatureB64: string) {
  try {
    const sig = Buffer.from(signatureB64, 'base64');
    if (sig.length !== 64) return false;
    return crypto.verify(null, message, publicKeyFromRaw(rawPublicKey), sig);
  } catch {
    return false;
  }
}

/** A marksheet signature covers the 32 bytes of its document hash. */
export const verifyDocumentSignature = (rawPublicKey: string, documentHashHex: string, signatureB64: string) =>
  verifySignature(rawPublicKey, Buffer.from(documentHashHex, 'hex'), signatureB64);

/* ------------------------------------------------------------ Root key */

export function rootKeyInfo(): RootKeyInfo {
  if (!env.ROOT_PUBLIC_KEY) return { configured: false };
  const fingerprint = fingerprintOf(pemFromRaw(env.ROOT_PUBLIC_KEY));
  return { configured: true, publicKey: env.ROOT_PUBLIC_KEY, fingerprint, rootKeyId: rootKeyIdFromFingerprint(fingerprint) };
}

/** True when the certificate was signed by the configured root key. */
export function certificateSignedByRoot(cert: KeyCertificate) {
  const root = rootKeyInfo();
  if (!root.configured || cert.payload.rootKeyId !== root.rootKeyId) return false;
  return verifyDocumentSignature(root.publicKey!, sha256Hex(canonicalJson(cert.payload)), cert.signature);
}
