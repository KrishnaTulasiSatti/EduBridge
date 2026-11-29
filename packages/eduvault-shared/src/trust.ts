/**
 * Chain of trust for EduVault signatures:
 *
 *   root key (kept offline by the EduVault administrator)
 *     └─ signs a key certificate for each college key
 *          └─ the college key (kept by the college, never by EduVault) signs marksheets
 *
 * Partners such as EduBridge keep the root PUBLIC key in their own configuration, so a change made
 * only inside EduVault's database (a fake college or a swapped key) is detected.
 */

/** A college key is created in the college's browser, then waits for the root to certify it. */
export const SIGNING_KEY_STATUSES = ['AWAITING_CERTIFICATE', 'ACTIVE', 'RETIRED'] as const;
export type SigningKeyStatus = (typeof SIGNING_KEY_STATUSES)[number];
export const SIGNING_KEY_STATUS_LABELS: Record<SigningKeyStatus, string> = {
  AWAITING_CERTIFICATE: 'Waiting for certificate',
  ACTIVE: 'Active',
  RETIRED: 'Retired',
};

/** INSTITUTION: the college holds the private key. EDUVAULT: an older key that EduVault held for the college (no longer used to sign). */
export const KEY_CUSTODIES = ['INSTITUTION', 'EDUVAULT'] as const;
export type KeyCustody = (typeof KEY_CUSTODIES)[number];

/** College keys are certified for this long. After that the college creates a new key. */
export const KEY_VALIDITY_YEARS = 2;

/** DER prefix that turns a raw 32-byte Ed25519 public key into an SPKI public key. */
export const ED25519_SPKI_PREFIX_HEX = '302a300506032b6570032100';

/** PBKDF2 rounds for key files. High on purpose: it slows down password guessing on a stolen file. */
export const KEY_FILE_PBKDF2_ITERATIONS = 600_000;

/**
 * A password-protected private key, saved as a file by its owner.
 * The secret key is AES-256-GCM encrypted with a key derived from the password (PBKDF2-SHA-256).
 * `encryptedSecretKey` holds the ciphertext followed by the 16-byte GCM tag (the Web Crypto layout).
 */
export interface KeyFile {
  format: 'eduvault.key-file/v1';
  purpose: 'INSTITUTION' | 'ROOT';
  keyId: string;
  /** Who the key belongs to, shown when the file is opened. */
  label: string;
  algorithm: 'Ed25519';
  /** Raw 32-byte public key, base64url. */
  publicKey: string;
  createdAt: string;
  kdf: { name: 'PBKDF2'; hash: 'SHA-256'; iterations: number; salt: string };
  cipher: { name: 'AES-GCM'; iv: string };
  encryptedSecretKey: string;
}

/** The content the root key signs to vouch for one college key. */
export interface KeyCertificatePayload {
  schema: 'eduvault.key-certificate/v1';
  rootKeyId: string;
  institution: { institutionId: string; code: string; name: string; university: string };
  keyId: string;
  algorithm: 'Ed25519';
  /** Raw 32-byte public key, base64url. Partners must check signatures with THIS key. */
  publicKey: string;
  custody: KeyCustody;
  /** Marksheets signed outside this window are not accepted. */
  validFrom: string;
  validTo: string;
  certifiedAt: string;
}

/** Ed25519 signature (base64) by the root key over SHA-256(canonicalJson(payload)). */
export interface KeyCertificate {
  payload: KeyCertificatePayload;
  signature: string;
}

export interface RegistryKey {
  keyId: string;
  algorithm: 'Ed25519';
  publicKeyPem: string;
  /** Raw 32-byte public key, base64url. */
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  status: SigningKeyStatus;
  custody: KeyCustody;
  retiredAt?: string;
  certificate?: KeyCertificate;
}

/** The root public key EduVault is configured with. Partners compare it with their own copy. */
export interface RootKeyInfo {
  configured: boolean;
  rootKeyId?: string;
  publicKey?: string;
  fingerprint?: string;
}

/** The message a college signs to prove it holds the private key when it registers a public key. */
export const keyRegistrationMessage = (institutionId: string, publicKey: string) =>
  `eduvault-key-registration|${institutionId}|${publicKey}`;

/** Root key IDs are derived from the key itself, so a file and a configuration can be compared at a glance. */
export const rootKeyIdFromFingerprint = (fingerprint: string) => `ROOT-${fingerprint.replace(/\s/g, '').slice(0, 8)}`;

/** The signing-key information an institution sees about itself. */
export interface InstitutionKeyDTO {
  keyId: string;
  fingerprint: string;
  publicKey: string;
  status: SigningKeyStatus;
  custody: KeyCustody;
  createdAt: string;
  retiredAt?: string;
  retiredReason?: string;
  certifiedAt?: string;
  validTo?: string;
}

/** A key as the EduVault administrator sees it on the certificates page. */
export interface AdminKeyDTO extends InstitutionKeyDTO {
  institution: { institutionId: string; code: string; name: string; university: string; status: string; website?: string };
  contact?: { name: string; designation?: string; email: string };
  certificate?: KeyCertificate;
}

/** Data the issuer browser signs to issue a marksheet. */
export interface PreparedIssue {
  documentHash: string;
  keyId: string;
  keyFingerprint: string;
  expiresAt: string;
}
