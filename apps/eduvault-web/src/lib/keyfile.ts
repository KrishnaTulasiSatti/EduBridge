import * as ed from '@noble/ed25519';
import { useSyncExternalStore } from 'react';
import { ED25519_SPKI_PREFIX_HEX, KEY_FILE_PBKDF2_ITERATIONS, canonicalJson, type KeyFile } from '@eduvault/shared';

/**
 * Signing keys in the browser. Private keys are created here, saved by their owner as a
 * password-protected file, and opened here again when needed. They are never sent to EduVault.
 * An opened key stays in this tab's memory only, until sign-out or the tab is closed.
 */

/* ------------------------------------------------------------ Encoding */

const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const toB64url = (bytes: Uint8Array) => toB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function fromB64url(s: string) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '='));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
const fromHex = (hex: string) => Uint8Array.from(hex.match(/.{2}/g) ?? [], (h) => parseInt(h, 16));
const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
/** A fresh ArrayBuffer copy, which every Web Crypto call accepts. */
const ab = (u: Uint8Array) => u.slice().buffer as ArrayBuffer;
const text = (s: string) => new TextEncoder().encode(s);

export async function sha256Hex(data: Uint8Array | string) {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', ab(typeof data === 'string' ? text(data) : data))));
}

/** Same fingerprint EduVault shows: SHA-256 of the DER public key, 8 groups of 4 hex characters. */
export async function fingerprintOf(publicKeyB64url: string) {
  const der = new Uint8Array([...fromHex(ED25519_SPKI_PREFIX_HEX), ...fromB64url(publicKeyB64url)]);
  return (await sha256Hex(der)).slice(0, 32).toUpperCase().match(/.{4}/g)!.join(' ');
}

/* ---------------------------------------------------------- Key files */

async function passwordKey(password: string, salt: Uint8Array, iterations: number) {
  const base = await crypto.subtle.importKey('raw', ab(text(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: ab(salt), iterations }, base, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

export async function generateKeyPair() {
  const { secretKey, publicKey } = await ed.keygenAsync();
  return { secretKey, publicKey: toB64url(publicKey) };
}

export async function createKeyFile(
  secretKey: Uint8Array,
  meta: { purpose: KeyFile['purpose']; keyId: string; label: string; publicKey: string },
  password: string,
): Promise<KeyFile> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await passwordKey(password, salt, KEY_FILE_PBKDF2_ITERATIONS);
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: ab(iv) }, key, ab(secretKey)));
  return {
    format: 'eduvault.key-file/v1',
    ...meta,
    algorithm: 'Ed25519',
    createdAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KEY_FILE_PBKDF2_ITERATIONS, salt: toB64url(salt) },
    cipher: { name: 'AES-GCM', iv: toB64url(iv) },
    encryptedSecretKey: toB64url(data),
  };
}

export class KeyFileError extends Error {}

/** Reads a key file and decrypts its private key with the password. */
export async function openKeyFile(fileText: string, password: string, purpose: KeyFile['purpose']) {
  let file: KeyFile;
  try {
    file = JSON.parse(fileText) as KeyFile;
  } catch {
    throw new KeyFileError('This is not an EduVault key file.');
  }
  if (file?.format !== 'eduvault.key-file/v1' || file.algorithm !== 'Ed25519' || !file.kdf?.salt || !file.cipher?.iv) {
    throw new KeyFileError('This is not an EduVault key file.');
  }
  if (file.purpose !== purpose) {
    throw new KeyFileError(purpose === 'ROOT' ? 'This is a college key file, not the root key file.' : 'This is the root key file, not your college key file.');
  }
  let secretKey: Uint8Array;
  try {
    const key = await passwordKey(password, fromB64url(file.kdf.salt), file.kdf.iterations);
    secretKey = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ab(fromB64url(file.cipher.iv)) }, key, ab(fromB64url(file.encryptedSecretKey))));
  } catch {
    throw new KeyFileError('Wrong password, or the file is damaged.');
  }
  if (toB64url(await ed.getPublicKeyAsync(secretKey)) !== file.publicKey) throw new KeyFileError('The key file is damaged.');
  return { file, secretKey };
}

export function downloadKeyFile(file: KeyFile) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `${file.keyId}.eduvault-key.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ------------------------------------------------------------- Signing */

/** Ed25519 signature (base64) over the 32 bytes of a SHA-256 hash, the format EduVault checks. */
export async function signHash(hashHex: string, secretKey: Uint8Array) {
  return toB64(await ed.signAsync(fromHex(hashHex), secretKey));
}

export async function signText(message: string, secretKey: Uint8Array) {
  return toB64(await ed.signAsync(text(message), secretKey));
}

/** Signs any record the EduVault way: SHA-256 of its canonical JSON. */
export async function signRecord(record: unknown, secretKey: Uint8Array) {
  return signHash(await sha256Hex(canonicalJson(record)), secretKey);
}

/* --------------------------------------------------- Opened key (memory) */

export interface OpenedKey {
  keyId: string;
  label: string;
  publicKey: string;
  secretKey: Uint8Array;
}

const opened: Partial<Record<KeyFile['purpose'], OpenedKey>> = {};
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function rememberKey(purpose: KeyFile['purpose'], key: OpenedKey) {
  opened[purpose] = key;
  emit();
}

export function forgetKey(purpose?: KeyFile['purpose']) {
  for (const p of purpose ? [purpose] : (Object.keys(opened) as KeyFile['purpose'][])) {
    opened[p]?.secretKey.fill(0);
    delete opened[p];
  }
  emit();
}

export function useOpenedKey(purpose: KeyFile['purpose']) {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => opened[purpose],
  );
}
