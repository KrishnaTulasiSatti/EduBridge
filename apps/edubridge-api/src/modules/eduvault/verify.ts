import crypto from 'node:crypto';
import { canonicalJson, ED25519_SPKI_PREFIX_HEX, type IssuerRegistryEntry, type RedeemResponse, type RegistryKey } from '@eduvault/shared';
import type { ChainCheck, DocumentStatus, DocumentVerificationDTO, KeyPinState, TransparencyCheck, VerificationCheck } from '@edubridge/shared';

/* ------------------------------------------------------------ Matching */

const tokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** Names match if they contain the same words in any order; a missing middle name or initial is tolerated. */
export function namesMatch(a: string, b: string) {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.length || !tb.length) return false;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  const set = new Set(long);
  if (short.length === long.length) return short.every((t) => set.has(t));
  return short.length >= 2 && short.every((t) => set.has(t));
}

/** Institution and university names: ignores case, punctuation, "(Test)" labels and common filler words. */
export function institutionsMatch(a: string, b: string) {
  const filler = new Set(['of', 'the', 'and', 'college', 'university', 'institute', 'institution']);
  const ta = tokens(a).filter((t) => !filler.has(t));
  const tb = tokens(b).filter((t) => !filler.has(t));
  if (!ta.length || !tb.length) return false;
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  const set = new Set(long);
  // Same words, or a shortened form with at least two distinctive words ("Krishna Valley Engineering").
  return short.every((t) => set.has(t)) && (short.length === long.length || short.length >= 2);
}

export function rollNumbersMatch(a: string, b: string) {
  const n = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return !!n(a) && n(a) === n(b);
}

/* ------------------------------------------------------------ Keys */

const sha256 = (data: string | Buffer) => crypto.createHash('sha256').update(data).digest('hex');

/** Raw 32-byte Ed25519 public key (base64url) → Node public key, or null if it is not one. */
function publicKeyFromRaw(raw: string | undefined) {
  try {
    const bytes = Buffer.from(raw ?? '', 'base64url');
    if (bytes.length !== 32) return null;
    return crypto.createPublicKey({ key: Buffer.concat([Buffer.from(ED25519_SPKI_PREFIX_HEX, 'hex'), bytes]), format: 'der', type: 'spki' });
  } catch {
    return null;
  }
}

function ed25519Verify(key: crypto.KeyObject | null, hashHex: string, signatureB64: string) {
  if (!key) return false;
  try {
    return crypto.verify(null, Buffer.from(hashHex, 'hex'), key, Buffer.from(signatureB64, 'base64'));
  } catch {
    return false;
  }
}

/** Same fingerprint format EduVault shows: SHA-256 of the DER key, 8 groups of 4. */
export function fingerprintOfRaw(raw: string) {
  const key = publicKeyFromRaw(raw);
  if (!key) return '';
  const hex = sha256(key.export({ type: 'spki', format: 'der' })).slice(0, 32).toUpperCase();
  return hex.match(/.{4}/g)!.join(' ');
}

export type CertificateProblem =
  | 'NO_ROOT'
  | 'NO_KEY'
  | 'NO_CERTIFICATE'
  | 'BAD_CERTIFICATE'
  | 'OUTSIDE_VALIDITY'
  | 'AFTER_RETIREMENT';

export interface CertificateCheck {
  certified: boolean;
  problem?: CertificateProblem;
  key?: RegistryKey;
  /** The public key named in a valid certificate. Signatures are checked with this, not the registry's copy. */
  certifiedPublicKey?: string;
  validTo?: string;
}

/**
 * Layer 2: the college key must carry a certificate signed by EduVault's root key. The root public key
 * comes from EduBridge's OWN configuration, so EduVault cannot vouch for a key on its own.
 */
export function checkKeyCertificate(shared: RedeemResponse['document'], issuer: IssuerRegistryEntry | null, rootPublicKey: string): CertificateCheck {
  const key = issuer?.keys.find((k) => k.keyId === shared.signature.keyId);
  const root = publicKeyFromRaw(rootPublicKey);
  if (!root) return { certified: false, problem: 'NO_ROOT', key };
  if (!key) return { certified: false, problem: 'NO_KEY' };
  const cert = key.certificate;
  if (!cert?.payload || !cert.signature) return { certified: false, problem: 'NO_CERTIFICATE', key };

  const p = cert.payload;
  const describesKey =
    p.schema === 'eduvault.key-certificate/v1' &&
    p.algorithm === 'Ed25519' &&
    p.keyId === shared.signature.keyId &&
    p.institution?.institutionId === shared.payload.issuer.institutionId &&
    !!publicKeyFromRaw(p.publicKey);
  if (!describesKey || !ed25519Verify(root, sha256(canonicalJson(p)), cert.signature)) {
    return { certified: false, problem: 'BAD_CERTIFICATE', key };
  }

  const issuedAt = new Date(shared.payload.issuedAt);
  if (Number.isNaN(+issuedAt) || issuedAt < new Date(p.validFrom) || issuedAt > new Date(p.validTo)) {
    return { certified: false, problem: 'OUTSIDE_VALIDITY', key, certifiedPublicKey: p.publicKey, validTo: p.validTo };
  }
  // A key the college retired (for example because it was lost) cannot sign after that date.
  if (key.retiredAt && issuedAt > new Date(key.retiredAt)) {
    return { certified: false, problem: 'AFTER_RETIREMENT', key, certifiedPublicKey: p.publicKey, validTo: p.validTo };
  }
  return { certified: true, key, certifiedPublicKey: p.publicKey, validTo: p.validTo };
}

const CERTIFICATE_NOTES: Record<CertificateProblem, string> = {
  NO_ROOT: 'EduBridge has no copy of EduVault’s root key, so the college key could not be checked.',
  NO_KEY: 'The signing key is not in the EduVault registry.',
  NO_CERTIFICATE: 'The college’s signing key has no certificate from EduVault’s root key yet.',
  BAD_CERTIFICATE: 'The certificate of the signing key is not signed by EduVault’s root key, or does not match the key. The registry may have been changed.',
  OUTSIDE_VALIDITY: 'The marksheet was signed outside the dates the signing key was certified for.',
  AFTER_RETIREMENT: 'The marksheet was signed after the college retired this signing key.',
};

const PIN_NOTES: Record<Exclude<KeyPinState, 'TRUSTED'>, string> = {
  NEW_KEY: 'The college has started using a new signing key. An EduBridge admin must approve it.',
  CHANGED: 'A different key appeared under a key ID EduBridge already knows. An EduBridge admin must check it.',
  BLOCKED: 'An EduBridge admin has blocked this signing key.',
};

export const LOG_NOTES: Record<NonNullable<TransparencyCheck['problem']>, string> = {
  BAD_SIGNATURE: 'The tree head from EduVault’s public log is not validly signed.',
  LOG_KEY_CHANGED: 'EduVault’s public log is now signed with a different key than before.',
  SHRUNK: 'EduVault’s public log is smaller than before. Entries were removed.',
  FORKED: 'EduVault’s public log no longer contains the history EduBridge saw before. It was rewritten.',
  NOT_LOGGED: 'The college key or this marksheet is not in EduVault’s public log.',
  BAD_ENTRIES: 'The entries EduVault serves do not rebuild its own signed log. It may be showing different versions to different parties.',
};

export const CHAIN_NOTES: Record<NonNullable<ChainCheck['problem']>, string> = {
  CHAIN_MISMATCH: 'EduVault’s log does not match the version anchored on the blockchain. Its history was changed.',
  BEHIND_CHAIN: 'EduVault’s log is smaller than the version anchored on the blockchain. Entries were removed.',
  BACKDATED: 'The marksheet claims an issue date, but it was not in the blockchain anchor made soon after that date. It may have been backdated.',
  STALE_ANCHOR: 'EduVault’s log has grown, but it has not been anchored on the blockchain for longer than allowed. Entries may be hidden from other parties.',
};

/* --------------------------------------------------------- Signature */

/**
 * Recomputes the SHA-256 of the canonical document and checks the Ed25519 signature.
 * When the key's certificate is valid, the certified public key is used; otherwise the registry's copy.
 */
export function checkSignature(shared: RedeemResponse['document'], issuer: IssuerRegistryEntry | null, cert?: CertificateCheck) {
  const computedHash = sha256(canonicalJson(shared.payload));
  const hashMatches = computedHash === shared.signature.documentHash;
  // The PDF itself is covered by the signature through its SHA-256 in the payload.
  const fileHash = sha256(Buffer.from(shared.fileBase64 ?? '', 'base64'));
  const fileHashMatches = !!shared.payload.file?.sha256 && fileHash === shared.payload.file.sha256;
  const key = issuer?.keys.find((k) => k.keyId === shared.signature.keyId);
  let publicKey: crypto.KeyObject | null = null;
  if (cert?.certifiedPublicKey) publicKey = publicKeyFromRaw(cert.certifiedPublicKey);
  else if (key) {
    try {
      publicKey = crypto.createPublicKey(key.publicKeyPem);
    } catch {
      publicKey = null;
    }
  }
  const signatureValid = shared.signature.algorithm === 'Ed25519' && ed25519Verify(publicKey, computedHash, shared.signature.signature);
  return { computedHash, hashMatches, fileHashMatches, signatureValid, key };
}

/* ------------------------------------------------------------ Result */

export interface ApplicantDetails {
  fullName: string;
  rollNumber?: string;
  institutionName?: string;
  university?: string;
}

export interface KeyTrust {
  certificate: CertificateCheck;
  /** EduBridge's own record of the key. Only looked up for certified keys. */
  pin?: KeyPinState;
  /** Model B: the transparency log check. Missing when switched off or not reached. */
  transparency?: TransparencyCheck;
  /** Model C: the blockchain anchor check. */
  chain?: ChainCheck;
}

export function assessMarksheet(
  shared: RedeemResponse,
  issuer: IssuerRegistryEntry | null,
  applicant: ApplicantDetails,
  trust: KeyTrust,
): { status: DocumentStatus; verification: DocumentVerificationDTO } {
  const doc = shared.document;
  const p = doc.payload;
  const sig = checkSignature(doc, issuer, trust.certificate);
  const cert = trust.certificate;
  const certFatal = cert.problem === 'BAD_CERTIFICATE' || cert.problem === 'OUTSIDE_VALIDITY' || cert.problem === 'AFTER_RETIREMENT';
  const logProblem = trust.transparency?.problem;
  const chainProblem = trust.chain?.problem;
  const keyNote = cert.problem
    ? CERTIFICATE_NOTES[cert.problem]
    : trust.pin && trust.pin !== 'TRUSTED'
      ? PIN_NOTES[trust.pin]
      : logProblem
        ? LOG_NOTES[logProblem]
        : chainProblem
          ? CHAIN_NOTES[chainProblem]
          : undefined;
  // The issuer must be in the registry under the same ID the document names, and currently trusted.
  const issuerTrusted = !!issuer && issuer.institutionId === p.issuer.institutionId && issuer.status === 'ACTIVE';

  const checks: VerificationCheck[] = [
    { field: 'Student name', application: applicant.fullName, document: p.student.name, match: namesMatch(applicant.fullName, p.student.name) },
    { field: 'Roll number', application: applicant.rollNumber, document: p.student.rollNumber, match: rollNumbersMatch(applicant.rollNumber ?? '', p.student.rollNumber) },
    { field: 'Institution', application: applicant.institutionName, document: p.issuer.name, match: institutionsMatch(applicant.institutionName ?? '', p.issuer.name) },
    { field: 'University', application: applicant.university, document: p.issuer.university, match: institutionsMatch(applicant.university ?? '', p.issuer.university) },
  ];
  const mismatches = checks.filter((c) => !c.match);

  let status: DocumentStatus;
  let summary: string;
  if (!sig.hashMatches || !sig.signatureValid || !sig.fileHashMatches) {
    status = 'REJECTED';
    summary = !issuer
      ? 'The issuing institution could not be found in the EduVault registry, so the signature could not be trusted.'
      : !sig.fileHashMatches && sig.signatureValid && sig.hashMatches
        ? 'The marksheet PDF received is not the file the institution signed. It may have been replaced or altered.'
        : 'The digital signature does not match the document. Its contents may have been altered.';
  } else if (doc.status === 'REVOKED') {
    status = 'REJECTED';
    summary = 'The signature is valid, but the institution has revoked this marksheet.';
  } else if (trust.transparency?.revokedInLog) {
    status = 'REJECTED';
    summary = 'EduVault presented this marksheet as valid, but the public log records that the institution revoked it.';
  } else if (trust.transparency?.keyRetiredInLog && new Date(p.issuedAt) > new Date(trust.transparency.keyRetiredInLog)) {
    status = 'REJECTED';
    summary = 'The public log records that the signing key was retired before this marksheet’s issue date.';
  } else if (certFatal || trust.pin === 'BLOCKED') {
    status = 'REJECTED';
    summary = `The signature matches, but the signing key cannot be trusted. ${keyNote}`;
  } else if (!cert.certified || (trust.pin && trust.pin !== 'TRUSTED')) {
    status = 'REVIEW_REQUIRED';
    summary = `The signature is valid, but the signing key still needs checking. ${keyNote} A reviewer will check the marksheet.`;
  } else if (logProblem) {
    status = 'REVIEW_REQUIRED';
    summary = `The signature is valid, but the public log check did not pass. ${keyNote} A reviewer will check the marksheet.`;
  } else if (chainProblem) {
    status = 'REVIEW_REQUIRED';
    summary = `The signature is valid, but the blockchain check did not pass. ${keyNote} A reviewer will check the marksheet.`;
  } else if (!issuerTrusted) {
    status = 'REVIEW_REQUIRED';
    summary = 'The signature is valid, but the issuing institution is not currently a trusted issuer. A reviewer will check it.';
  } else if (mismatches.length) {
    status = 'REVIEW_REQUIRED';
    const fields = mismatches.map((m) => m.field.toLowerCase()).join(', ');
    summary = `The signature is valid, but the ${fields} on the marksheet ${mismatches.length > 1 ? 'do' : 'does'} not match your application. A reviewer will check it.`;
  } else {
    status = 'VERIFIED';
    summary = `Signed by ${p.issuer.name} and unchanged since it was issued. The details match your application.`;
  }

  return {
    status,
    verification: {
      method: 'EDUVAULT_SIGNATURE',
      verifiedAt: new Date().toISOString(),
      consentReference: shared.consentReference,
      documentId: p.documentId,
      documentStatus: doc.status,
      issuer: { ...p.issuer, registryStatus: issuer?.status },
      keyId: doc.signature.keyId,
      keyFingerprint: cert.certifiedPublicKey ? fingerprintOfRaw(cert.certifiedPublicKey) : sig.key?.fingerprint,
      keyCertified: cert.certified,
      keyCustody: sig.key?.custody,
      keyPin: trust.pin,
      keyNote,
      transparency: trust.transparency,
      chain: trust.chain,
      documentHash: sig.computedHash,
      hashMatches: sig.hashMatches,
      fileHashMatches: sig.fileHashMatches,
      signatureValid: sig.signatureValid,
      issuerTrusted,
      checks,
      summary,
      marksheet: {
        studentName: p.student.name,
        rollNumber: p.student.rollNumber,
        programme: p.programme,
        semester: p.semester,
        academicYear: p.academicYear,
        examSession: p.examSession,
        result: p.result,
        percentage: p.percentage,
        fileSha256: p.file.sha256,
        fileSize: p.file.size,
        issuedAt: p.issuedAt,
        testData: p.testData === true,
      },
    },
  };
}
