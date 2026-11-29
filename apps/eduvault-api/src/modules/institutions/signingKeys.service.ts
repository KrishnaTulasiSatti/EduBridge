import crypto from 'node:crypto';
import type { Request } from 'express';
import { Types } from 'mongoose';
import {
  KEY_VALIDITY_YEARS,
  keyRegistrationMessage,
  type AdminKeyDTO,
  type InstitutionKeyDTO,
  type KeyCertificate,
  type KeyCertificatePayload,
  type KeyCustody,
  type SigningKeyStatus,
} from '@eduvault/shared';
import { AppError } from '../../utils/AppError';
import { AUDIT_ACTIONS, audit } from '../audit/audit.service';
import { User } from '../auth/user.model';
import { issuerInstitution } from '../records/records.service';
import { logEvent } from '../transparency/log';
import { Institution, activeKey, awaitingKey, type InstitutionDoc, type SigningKeyDoc } from './institution.model';
import { certificateSignedByRoot, fingerprintOf, pemFromRaw, rawFromPem, rootKeyInfo, verifySignature } from './keys';

const DAY_MS = 24 * 3600 * 1000;

export function toKeyDTO(k: SigningKeyDoc): InstitutionKeyDTO {
  const cert = k.certificate?.payload as KeyCertificatePayload | undefined;
  return {
    keyId: k.keyId,
    fingerprint: k.fingerprint,
    publicKey: k.publicKey,
    status: k.status as SigningKeyStatus,
    custody: k.custody as KeyCustody,
    createdAt: k.createdAt.toISOString(),
    retiredAt: k.retiredAt?.toISOString(),
    retiredReason: k.retiredReason ?? undefined,
    certifiedAt: cert?.certifiedAt,
    validTo: cert?.validTo,
  };
}

/** True while the key's certificate covers this moment. */
export function certificateCovers(k: SigningKeyDoc, at = new Date()) {
  const cert = k.certificate?.payload as KeyCertificatePayload | undefined;
  return !!cert && new Date(cert.validFrom) <= at && at <= new Date(cert.validTo);
}

/* ------------------------------------------------------------ Issuer */

export async function myKeys(userId: string) {
  const inst = await issuerInstitution(userId);
  return [...inst.signingKeys].sort((a, b) => +b.createdAt - +a.createdAt).map(toKeyDTO);
}

/**
 * Registers the public half of a key the college created in its browser.
 * `proof` is a signature over keyRegistrationMessage(...), so the college must really hold the private key.
 * A key still waiting for its certificate is replaced (for example if its file was lost before it was certified).
 */
export async function registerKey(userId: string, input: { publicKey: string; proof: string }, req: Request) {
  const inst = await issuerInstitution(userId, { write: true });
  let pem: string;
  try {
    pem = pemFromRaw(input.publicKey);
  } catch {
    throw AppError.badRequest('This is not a valid Ed25519 public key');
  }
  if (!verifySignature(input.publicKey, Buffer.from(keyRegistrationMessage(inst.id, input.publicKey)), input.proof)) {
    throw AppError.badRequest('The proof signature does not match this key');
  }
  if (await Institution.exists({ 'signingKeys.publicKey': input.publicKey })) {
    throw AppError.conflict('This key is already registered');
  }

  const replaced = awaitingKey(inst);
  if (replaced) inst.signingKeys.pull({ keyId: replaced.keyId });
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const keyId = `${inst.code}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
  inst.signingKeys.push({
    keyId,
    algorithm: 'Ed25519',
    publicKeyPem: pem,
    publicKey: input.publicKey,
    fingerprint: fingerprintOf(pem),
    status: 'AWAITING_CERTIFICATE',
    custody: 'INSTITUTION',
    createdAt: new Date(),
    createdBy: new Types.ObjectId(userId),
  });
  await inst.save();
  const key = inst.signingKeys.find((k) => k.keyId === keyId)!;
  await audit({
    actorId: userId,
    actorRole: 'ISSUER',
    action: AUDIT_ACTIONS.SIGNING_KEY_CREATED,
    resourceType: 'Institution',
    resourceId: inst.id,
    metadata: { keyId, fingerprint: key.fingerprint, replaced: replaced?.keyId },
    req,
  });
  return toKeyDTO(key);
}

/** Stops a key from signing, for example when its file or password may have been lost or stolen. */
export async function retireKey(userId: string, keyId: string, reason: string, req: Request) {
  const inst = await issuerInstitution(userId);
  const key = inst.signingKeys.find((k) => k.keyId === keyId);
  if (!key) throw AppError.notFound('Key not found');
  if (key.status === 'RETIRED') throw AppError.conflict('This key is already retired');
  if (key.status === 'AWAITING_CERTIFICATE') {
    // Never certified, so it never signed anything: just remove it.
    inst.signingKeys.pull({ keyId });
  } else {
    key.status = 'RETIRED';
    key.retiredAt = new Date();
    key.retiredReason = reason;
  }
  await inst.save();
  if (key.retiredAt && key.certificate) {
    await logEvent({ type: 'KEY_RETIRED', institutionId: inst.id, keyId, retiredAt: key.retiredAt.toISOString() });
  }
  await audit({ actorId: userId, actorRole: 'ISSUER', action: AUDIT_ACTIONS.SIGNING_KEY_RETIRED, resourceType: 'Institution', resourceId: inst.id, metadata: { keyId, reason }, req });
  return myKeys(userId);
}

/* ------------------------------------------------------------- Admin */

export async function adminKeys(): Promise<AdminKeyDTO[]> {
  const list = await Institution.find({ 'signingKeys.0': { $exists: true } }).sort({ name: 1 });
  const contacts = await User.find({ _id: { $in: list.map((i) => i.contact).filter(Boolean) } }).select('fullName designation email');
  const byId = new Map(contacts.map((c) => [c.id, c]));
  return list.flatMap((inst) => {
    const c = inst.contact ? byId.get(String(inst.contact)) : undefined;
    return inst.signingKeys.map((k) => ({
      ...toKeyDTO(k),
      institution: { institutionId: inst.id, code: inst.code, name: inst.name, university: inst.university, status: inst.status, website: inst.website ?? undefined },
      contact: c ? { name: c.fullName, designation: c.designation ?? undefined, email: c.email } : undefined,
      certificate: k.certificate ? { payload: k.certificate.payload as KeyCertificatePayload, signature: k.certificate.signature } : undefined,
    }));
  });
}

function sameInstitution(p: KeyCertificatePayload, inst: InstitutionDoc) {
  const i = p.institution;
  return i?.institutionId === inst.id && i.code === inst.code && i.name === inst.name && i.university === inst.university;
}

/**
 * Stores a certificate that the administrator's browser signed with the offline root key.
 * The server only checks it: it cannot create one, because it never has the root private key.
 */
export async function certifyKey(adminId: string, institutionId: string, keyId: string, cert: KeyCertificate, req: Request) {
  const root = rootKeyInfo();
  if (!root.configured) throw AppError.conflict('The root key is not set up on this server. Run npm run root-key first.');
  const inst = Types.ObjectId.isValid(institutionId) ? await Institution.findById(institutionId) : null;
  const key = inst?.signingKeys.find((k) => k.keyId === keyId);
  if (!inst || !key) throw AppError.notFound('Key not found');

  const legacy = key.custody === 'EDUVAULT';
  if (key.certificate) throw AppError.conflict('This key already has a certificate');
  if (!legacy && key.status !== 'AWAITING_CERTIFICATE') throw AppError.conflict('Only a key waiting for a certificate can be certified');
  if (!legacy && inst.status !== 'ACTIVE') throw AppError.conflict('The institution must be approved before its key is certified');

  const p = cert.payload;
  const from = new Date(p?.validFrom);
  const to = new Date(p?.validTo);
  const valid =
    p?.schema === 'eduvault.key-certificate/v1' &&
    p.algorithm === 'Ed25519' &&
    p.keyId === key.keyId &&
    p.publicKey === key.publicKey &&
    p.custody === key.custody &&
    sameInstitution(p, inst) &&
    !Number.isNaN(+from) &&
    !Number.isNaN(+to) &&
    to > from &&
    // A new key is certified for at most KEY_VALIDITY_YEARS; an old EduVault-held key only for the time it was in use.
    (legacy ? to <= (key.retiredAt ?? new Date()) : +to - +from <= KEY_VALIDITY_YEARS * 366 * DAY_MS && to > new Date());
  if (!valid) throw AppError.badRequest('The certificate does not describe this key correctly');
  if (!certificateSignedByRoot(cert)) throw AppError.badRequest('The certificate is not signed by the configured root key. Check you opened the right root key file.');

  key.certificate = { payload: p, signature: cert.signature, certifiedBy: new Types.ObjectId(adminId) };
  const retired: string[] = [];
  if (!legacy) {
    key.status = 'ACTIVE';
    // Rotation: the previous key stops signing. Marksheets it signed stay valid.
    for (const old of inst.signingKeys) {
      if (old.keyId !== key.keyId && old.status === 'ACTIVE') {
        old.status = 'RETIRED';
        old.retiredAt = new Date();
        old.retiredReason = 'Replaced by a new key';
        retired.push(old.keyId);
      }
    }
  }
  await inst.save();
  // Model B: the certificate, and any key it replaced, go into the public log.
  await logEvent({ type: 'KEY_CERTIFIED', institutionId: inst.id, keyId, publicKey: key.publicKey, custody: key.custody, certificateSignature: cert.signature });
  for (const k of inst.signingKeys) {
    if ((legacy ? k.keyId === keyId : retired.includes(k.keyId)) && k.retiredAt) {
      await logEvent({ type: 'KEY_RETIRED', institutionId: inst.id, keyId: k.keyId, retiredAt: k.retiredAt.toISOString() });
    }
  }
  await audit({
    actorId: adminId,
    actorRole: 'ADMIN',
    action: AUDIT_ACTIONS.SIGNING_KEY_CERTIFIED,
    resourceType: 'Institution',
    resourceId: inst.id,
    metadata: { keyId, fingerprint: key.fingerprint, custody: key.custody, validTo: p.validTo, rootKeyId: p.rootKeyId, retired },
    req,
  });
  return (await adminKeys()).find((k) => k.keyId === keyId)!;
}

/** The active key the issuer signs with, checked again on every issue. */
export function signingKeyFor(inst: InstitutionDoc) {
  const key = activeKey(inst);
  if (!key) {
    throw AppError.conflict(
      awaitingKey(inst)
        ? 'Your new signing key is waiting for its certificate from the EduVault administrator.'
        : 'Your institution has no signing key yet. Create one on the Signing key page.',
    );
  }
  if (!certificateCovers(key)) throw AppError.conflict('Your signing key’s certificate has expired. Create a new key on the Signing key page.');
  return key;
}

/* --------------------------------------------------------- Migration */

/**
 * Earlier versions created college keys on the server and kept the private keys (encrypted) here.
 * Those private keys are deleted and the keys retired: they can no longer sign, but marksheets they
 * signed stay verifiable once the administrator certifies them as older EduVault-held keys.
 * Uses the raw collection, because the removed field is no longer in the schema. Safe to run again.
 */
export async function migrateLegacyKeys() {
  const docs = await Institution.collection
    .find({ signingKeys: { $elemMatch: { $or: [{ encryptedPrivateKey: { $exists: true } }, { status: { $exists: false } }] } } })
    .toArray();
  const now = new Date();
  for (const d of docs) {
    const keys = (d.signingKeys as Record<string, unknown>[]).map((k) => {
      if (!('encryptedPrivateKey' in k) && k.status) return k;
      const { encryptedPrivateKey: _dropped, ...rest } = k;
      return {
        ...rest,
        publicKey: (rest.publicKey as string | undefined) ?? rawFromPem(rest.publicKeyPem as string),
        custody: 'EDUVAULT',
        status: 'RETIRED',
        retiredAt: (rest.retiredAt as Date | undefined) ?? now,
        retiredReason: (rest.retiredReason as string | undefined) ?? 'EduVault no longer keeps private keys. The college creates its own key.',
      };
    });
    await Institution.collection.updateOne({ _id: d._id }, { $set: { signingKeys: keys } });
  }
  if (docs.length) {
    await audit({ actorRole: 'SYSTEM', action: AUDIT_ACTIONS.LEGACY_KEYS_RETIRED, resourceType: 'Institution', metadata: { institutions: docs.length } });
  }
  return docs.length;
}
