import crypto from 'node:crypto';
import { canonicalJson, KEY_VALIDITY_YEARS, type KeyCertificate, type KeyCertificatePayload } from '@eduvault/shared';
import { env } from '../src/config/env';
import { hashPassword } from '../src/modules/auth/auth.service';
import { User } from '../src/modules/auth/user.model';
import { Institution, activeKey, type InstitutionDoc } from '../src/modules/institutions/institution.model';
import { fingerprintOf, rootKeyInfo } from '../src/modules/institutions/keys';
import { StudentRecord } from '../src/modules/records/models';

/* ------------------------------------------------------------ Keys */

/** Raw 32-byte public key (base64url), the format EduVault stores. */
export const rawPublicKey = (k: crypto.KeyObject) => crypto.createPublicKey(k).export({ format: 'jwk' }).x!;
/** Signs a hex hash the way the browser does: Ed25519 over the 32 hash bytes. */
export const signHex = (hex: string, key: crypto.KeyObject) => crypto.sign(null, Buffer.from(hex, 'hex'), key).toString('base64');
export const signText = (text: string, key: crypto.KeyObject) => crypto.sign(null, Buffer.from(text), key).toString('base64');

/** The test root key. In real use the private half stays in an offline file; here it stays in the test. */
export const TEST_ROOT = crypto.generateKeyPairSync('ed25519').privateKey;
env.ROOT_PUBLIC_KEY = rawPublicKey(TEST_ROOT);

/** College private keys created by the tests, by institution code. Never given to the server. */
export const collegeKeys = new Map<string, crypto.KeyObject>();

export function makeCertificate(
  inst: InstitutionDoc,
  key: { keyId: string; publicKey: string; custody: 'INSTITUTION' | 'EDUVAULT' },
  opts: { root?: crypto.KeyObject; validFrom?: Date; validTo?: Date; override?: Partial<KeyCertificatePayload> } = {},
): KeyCertificate {
  const from = opts.validFrom ?? new Date(Date.now() - 60_000);
  const to = opts.validTo ?? new Date(from.getTime() + KEY_VALIDITY_YEARS * 365 * 24 * 3600 * 1000);
  const payload: KeyCertificatePayload = {
    schema: 'eduvault.key-certificate/v1',
    rootKeyId: rootKeyInfo().rootKeyId!,
    institution: { institutionId: inst.id, code: inst.code, name: inst.name, university: inst.university },
    keyId: key.keyId,
    algorithm: 'Ed25519',
    publicKey: key.publicKey,
    custody: key.custody,
    validFrom: from.toISOString(),
    validTo: to.toISOString(),
    certifiedAt: new Date().toISOString(),
    ...opts.override,
  };
  const hash = crypto.createHash('sha256').update(canonicalJson(payload)).digest('hex');
  return { payload, signature: signHex(hash, opts.root ?? TEST_ROOT) };
}

/** Gives an approved test institution a college-held key that the test root has certified. */
function addCertifiedKey(inst: InstitutionDoc) {
  const priv = crypto.generateKeyPairSync('ed25519').privateKey;
  const publicKey = rawPublicKey(priv);
  const pem = crypto.createPublicKey(priv).export({ type: 'spki', format: 'pem' }).toString();
  const keyId = `${inst.code}-TEST-1`;
  inst.signingKeys.push({
    keyId,
    algorithm: 'Ed25519',
    publicKeyPem: pem,
    publicKey,
    fingerprint: fingerprintOf(pem),
    status: 'ACTIVE',
    custody: 'INSTITUTION',
    certificate: makeCertificate(inst, { keyId, publicKey, custody: 'INSTITUTION' }),
    createdAt: new Date(),
  });
  collegeKeys.set(inst.code, priv);
}

/** Test-only records for the automated tests (fictional). The app itself only creates the administrator: see src/scripts/seedData.ts. */
export const DEMO_PASSWORD = 'Demo@1234';

const INSTITUTIONS = [
  {
    code: 'KVCE-TEST',
    name: 'Krishna Valley College of Engineering (Test)',
    university: 'Coastal Technological University (Test)',
    city: 'Vijayawada',
    state: 'Andhra Pradesh',
    status: 'ACTIVE' as const,
    contact: { fullName: 'Suresh Babu', email: 'registrar@kvce.test', designation: 'Controller of Examinations' },
  },
  {
    code: 'RIS-TEST',
    name: 'Riverside Institute of Science (Test)',
    university: 'Coastal Technological University (Test)',
    city: 'Rajahmundry',
    state: 'Andhra Pradesh',
    status: 'PENDING' as const,
    contact: { fullName: 'Anita Desai', email: 'registrar@riverside.test', designation: 'Registrar' },
  },
];

export async function seedDemoData() {
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const now = new Date();
  let created = 0;

  const upsertUser = async (u: Record<string, unknown> & { email: string }) => {
    const res = await User.updateOne(
      { email: u.email },
      { $setOnInsert: { ...u, passwordHash, termsAcceptedAt: now } },
      { upsert: true },
    );
    created += res.upsertedCount;
    return (await User.findOne({ email: u.email }))!;
  };

  await upsertUser({ email: 'admin@eduvault.test', fullName: 'Kavya Nair', role: 'ADMIN', status: 'ACTIVE' });

  for (const def of INSTITUTIONS) {
    let inst = await Institution.findOne({ code: def.code });
    if (!inst) {
      const { contact: _contact, ...fields } = def;
      inst = await Institution.create({ ...fields, approvedAt: def.status === 'ACTIVE' ? now : undefined });
      created++;
    }
    if (inst.status === 'ACTIVE' && !activeKey(inst)) addCertifiedKey(inst);
    const contact = await upsertUser({
      ...def.contact,
      role: 'ISSUER',
      status: def.status === 'ACTIVE' ? 'ACTIVE' : 'PENDING_APPROVAL',
      institution: inst._id,
    });
    inst.contact ??= contact._id;
    await inst.save();
  }

  // A student of the test college who has already activated their EduVault account.
  const kvce = (await Institution.findOne({ code: 'KVCE-TEST' }))!;
  const student = await upsertUser({ email: 'student@edubridge.test', fullName: 'Rahul Kumar', role: 'STUDENT', status: 'ACTIVE' });
  const rec = await StudentRecord.updateOne(
    { institution: kvce._id, rollNumber: '21KV1A0542' },
    {
      $setOnInsert: {
        fullName: 'Rahul Kumar',
        programme: 'B.Tech Computer Science and Engineering',
        admissionYear: 2023,
        account: student._id,
        linkedAt: now,
      },
    },
    { upsert: true },
  );
  created += rec.upsertedCount;
  return created;
}
