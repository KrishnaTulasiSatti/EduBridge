import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
  consistencyPath,
  inclusionPath,
  leafHashOf,
  merkleRoot,
  type ChainAnchor,
  type LogEntryData,
  type SignedTreeHead,
  type IssuerRegistryEntry,
  type KeyCertificate,
  type KeyCertificatePayload,
  type MarksheetPayload,
  type RedeemResponse,
  type RegistryKey,
} from '@eduvault/shared';
import { createApp } from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { env } from '../src/config/env';
import { AppError } from '../src/utils/AppError';
import { TrustedKey } from '../src/modules/eduvault/trustedKeys';
import { LogWitness } from '../src/modules/eduvault/witness';
import { chainClient } from '../src/modules/eduvault/chain';
import { VaultError, vaultClient } from '../src/modules/eduvault/vaultClient';
import { assessMarksheet, checkKeyCertificate, institutionsMatch, namesMatch } from '../src/modules/eduvault/verify';
import { DEMO_PASSWORD, seedDemoUsers } from './fixtures';

/**
 * EduVault is replaced by a fake that signs with a real Ed25519 key,
 * so these tests exercise EduBridge's actual signature verification.
 */
const app = createApp();
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const pdfHash = sha;
const raw = (k: crypto.KeyObject) => crypto.createPublicKey(k).export({ format: 'jwk' }).x!;
const newKey = () => crypto.generateKeyPairSync('ed25519').privateKey;

/** EduVault's root key. EduBridge holds only its public half, in its own settings. */
const ROOT = newKey();
const privateKey = newKey();
const otherKey = newKey();
const INSTITUTION_ID = '665f1c2b9d3e4a0012345678';
const MARKSHEET_PDF = Buffer.from('%PDF-1.4\n% Semester 5 marksheet (test)\n%%EOF');
const YEAR = 365 * 24 * 3600 * 1000;

/** A fake EduVault transparency log with real Merkle proofs and a real signing key. */
const Hb = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());
const log = {
  key: newKey(),
  /** The entries themselves; leaves are derived from them, as in EduVault. */
  entries: [] as LogEntryData[],
  /** Lets a test serve entries that differ from the signed log (an equivocating server). */
  served: null as LogEntryData[] | null,
  get leaves() {
    return this.entries.map((e) => leafHashOf(e, Hb));
  },
  add(data: LogEntryData) {
    const leaf = leafHashOf(data, Hb);
    if (!this.leaves.includes(leaf)) this.entries.push(data);
  },
  head(): SignedTreeHead {
    const head = { schema: 'eduvault.tree-head/v1' as const, treeSize: this.leaves.length, rootHash: merkleRoot(this.leaves, Hb), timestamp: new Date().toISOString() };
    return { head, signature: crypto.sign(null, Buffer.from(sha(canonicalJson(head)), 'hex'), this.key).toString('base64'), logPublicKey: raw(this.key) };
  },
};

function certificate(key: crypto.KeyObject, keyId = 'KVCE-TEST-1', opts: { root?: crypto.KeyObject; validFrom?: Date; validTo?: Date } = {}): KeyCertificate {
  const from = opts.validFrom ?? new Date(Date.now() - YEAR);
  const payload: KeyCertificatePayload = {
    schema: 'eduvault.key-certificate/v1',
    rootKeyId: 'ROOT-TEST',
    institution: { institutionId: INSTITUTION_ID, code: 'KVCE-TEST', name: 'Krishna Valley College of Engineering (Test)', university: 'Coastal Technological University (Test)' },
    keyId,
    algorithm: 'Ed25519',
    publicKey: raw(key),
    custody: 'INSTITUTION',
    validFrom: from.toISOString(),
    validTo: (opts.validTo ?? new Date(from.getTime() + 2 * YEAR)).toISOString(),
    certifiedAt: from.toISOString(),
  };
  return { payload, signature: crypto.sign(null, Buffer.from(sha(canonicalJson(payload)), 'hex'), opts.root ?? ROOT).toString('base64') };
}

function registryKey(key: crypto.KeyObject, keyId = 'KVCE-TEST-1', cert: KeyCertificate | undefined = certificate(key, keyId), extra: Partial<RegistryKey> = {}): RegistryKey {
  return {
    keyId,
    algorithm: 'Ed25519',
    publicKeyPem: crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString(),
    publicKey: raw(key),
    fingerprint: 'AAAA BBBB',
    createdAt: new Date().toISOString(),
    status: 'ACTIVE',
    custody: 'INSTITUTION',
    certificate: cert,
    ...extra,
  };
}
/** Builds a registry key and records its certificate in the fake log, as EduVault does. */
function loggedKey(...args: Parameters<typeof registryKey>): RegistryKey {
  const k = registryKey(...args);
  if (k.certificate) {
    log.add({ type: 'KEY_CERTIFIED', institutionId: INSTITUTION_ID, keyId: k.keyId, publicKey: k.certificate.payload.publicKey, custody: k.custody, certificateSignature: k.certificate.signature });
  }
  return k;
}

const registry: IssuerRegistryEntry = {
  institutionId: INSTITUTION_ID,
  name: 'Krishna Valley College of Engineering (Test)',
  university: 'Coastal Technological University (Test)',
  code: 'KVCE-TEST',
  status: 'ACTIVE',
  keys: [loggedKey(privateKey)],
};
const withKeys = (...keys: RegistryKey[]): IssuerRegistryEntry => ({ ...registry, keys });

function payload(overrides: Partial<MarksheetPayload> = {}): MarksheetPayload {
  return {
    schema: 'eduvault.marksheet/v2',
    documentId: 'EVM-2026-000001',
    issuer: { institutionId: INSTITUTION_ID, name: registry.name, university: registry.university, code: 'KVCE-TEST' },
    student: { name: 'Rahul Kumar', rollNumber: '21KV1A0542' },
    programme: 'B.Tech Computer Science and Engineering',
    semester: 5,
    academicYear: '2025-26',
    examSession: 'November 2025',
    result: 'PASS',
    percentage: 78,
    file: { sha256: pdfHash(MARKSHEET_PDF), size: MARKSHEET_PDF.length, mimeType: 'application/pdf' },
    issuedAt: new Date().toISOString(),
    testData: true,
    ...overrides,
  };
}

function signed(p: MarksheetPayload, key = privateKey, pdf = MARKSHEET_PDF, keyId = 'KVCE-TEST-1', logIt = true): RedeemResponse {
  const documentHash = crypto.createHash('sha256').update(canonicalJson(p)).digest('hex');
  if (logIt) log.add({ type: 'MARKSHEET_ISSUED', institutionId: p.issuer.institutionId, keyId, documentId: p.documentId, documentHash });
  return {
    consentReference: 'CNS-2026-TESTTEST',
    sharedAt: new Date().toISOString(),
    document: {
      type: 'MARKSHEET',
      status: 'ISSUED',
      payload: p,
      signature: { algorithm: 'Ed25519', hashAlgorithm: 'SHA-256', documentHash, signature: crypto.sign(null, Buffer.from(documentHash, 'hex'), key).toString('base64'), keyId, keyFingerprint: 'AAAA BBBB' },
      fileBase64: pdf.toString('base64'),
    },
  };
}

let token = '';
let adminToken = '';
let lastState = '';

async function startImport() {
  const res = await request(app).post('/api/eduvault/requests').set('Authorization', token);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return lastState;
}
const complete = (body: Record<string, unknown>) => request(app).post('/api/eduvault/complete').set('Authorization', token).send(body);

beforeAll(async () => {
  await connectDB('');
  env.EDUVAULT_ROOT_PUBLIC_KEY = raw(ROOT);
  await seedDemoUsers();
  const admin = await request(app).post('/api/auth/login').send({ email: 'admin@edubridge.test', password: DEMO_PASSWORD });
  adminToken = `Bearer ${admin.body.accessToken}`;
  const reg = await request(app)
    .post('/api/auth/register')
    .send({ fullName: 'Rahul Kumar', email: 'rahul.vault@student.test', password: 'Strong@123', role: 'STUDENT', acceptTerms: true, phone: '9876543210' });
  token = `Bearer ${reg.body.accessToken}`;
  await request(app).post('/api/applications/current').set('Authorization', token);
});
afterAll(async () => {
  await disconnectDB();
});
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(vaultClient, 'createAccessRequest').mockImplementation(async (input) => {
    lastState = input.state;
    expect(input.redirectUri).toMatch(/\/dashboard\/eduvault\/callback$/);
    return { requestId: 'req-1', consentUrl: 'http://localhost:5174/consent/req-1', expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() };
  });
  vi.spyOn(vaultClient, 'getIssuer').mockResolvedValue(registry);
  vi.spyOn(vaultClient, 'getTreeHead').mockImplementation(async () => log.head());
  vi.spyOn(vaultClient, 'inclusionProof').mockImplementation(async (leaf, size) => {
    const leafIndex = log.leaves.slice(0, size).indexOf(leaf);
    if (leafIndex < 0) throw new VaultError(404, 'NOT_IN_LOG', 'This entry is not in the log');
    return { leafIndex, treeSize: size, path: inclusionPath(leafIndex, log.leaves.slice(0, size), Hb) };
  });
  vi.spyOn(vaultClient, 'consistencyProof').mockImplementation(async (first, second) => ({ first, second, path: consistencyPath(first, log.leaves.slice(0, second), Hb) }));
  vi.spyOn(vaultClient, 'logEntries').mockImplementation(async (start, limit) => {
    const list = log.served ?? log.entries;
    const items = list.slice(start, start + limit).map((data, i) => ({ index: start + i, data, leafHash: leafHashOf(data, Hb), createdAt: new Date().toISOString() }));
    return { items, total: list.length };
  });
});

describe('matching rules', () => {
  it('compares names and institutions sensibly', () => {
    expect(namesMatch('Rahul Kumar', 'KUMAR RAHUL')).toBe(true);
    expect(namesMatch('Rahul Kumar', 'Rahul Kumar S')).toBe(true);
    expect(namesMatch('Rahul', 'Rahul Kumar')).toBe(false);
    expect(namesMatch('Rahul Kumar', 'Ravi Kumar')).toBe(false);
    expect(institutionsMatch('Krishna Valley College of Engineering', 'Krishna Valley College of Engineering (Test)')).toBe(true);
    expect(institutionsMatch('College of Engineering', 'Krishna Valley College of Engineering (Test)')).toBe(false);
  });

  const assess = (pkg: RedeemResponse, issuer: IssuerRegistryEntry, pin: 'TRUSTED' | undefined = 'TRUSTED') =>
    assessMarksheet(pkg, issuer, { fullName: 'Rahul Kumar' }, { certificate: checkKeyCertificate(pkg.document, issuer, raw(ROOT)), pin });

  it('rejects a document signed with a different key', () => {
    const r = assess(signed(payload(), otherKey), registry);
    expect(r.status).toBe('REJECTED');
    expect(r.verification.signatureValid).toBe(false);
  });
});

describe('root certificates (attacks on the EduVault registry)', () => {
  const assess = (pkg: RedeemResponse, issuer: IssuerRegistryEntry) =>
    assessMarksheet(pkg, issuer, { fullName: 'Rahul Kumar' }, { certificate: checkKeyCertificate(pkg.document, issuer, raw(ROOT)), pin: 'TRUSTED' });

  it('rejects a swapped key whose certificate was made with a different root', () => {
    // An attacker inside EduVault replaces the college key with their own and signs a fake certificate.
    const attacker = newKey();
    const r = assess(signed(payload({ percentage: 99 }), attacker), withKeys(registryKey(attacker, 'KVCE-TEST-1', certificate(attacker, 'KVCE-TEST-1', { root: newKey() }))));
    expect(r.verification.signatureValid).toBe(true);
    expect(r.verification.keyCertified).toBe(false);
    expect(r.status).toBe('REJECTED');
  });

  it('rejects a registry entry whose key differs from the certified key', () => {
    // The certificate is genuine, but the registry's public key was swapped: the certified key is used, so it fails.
    const attacker = newKey();
    const r = assess(signed(payload(), attacker), withKeys(registryKey(attacker, 'KVCE-TEST-1', certificate(privateKey))));
    expect(r.verification.signatureValid).toBe(false);
    expect(r.status).toBe('REJECTED');
  });

  it('never verifies a key that has no certificate', () => {
    const attacker = newKey();
    const r = assess(signed(payload(), attacker), withKeys({ ...registryKey(attacker), certificate: undefined }));
    expect(r.verification.keyCertified).toBe(false);
    expect(r.status).toBe('REVIEW_REQUIRED');
  });

  it('rejects marksheets signed outside the certificate dates or after the key was retired', () => {
    const old = withKeys(registryKey(privateKey, 'KVCE-TEST-1', certificate(privateKey, 'KVCE-TEST-1', { validFrom: new Date(Date.now() - 3 * YEAR), validTo: new Date(Date.now() - YEAR) })));
    expect(assess(signed(payload()), old).status).toBe('REJECTED');

    const retired = withKeys(registryKey(privateKey, 'KVCE-TEST-1', certificate(privateKey), { status: 'RETIRED', retiredAt: new Date(Date.now() - 60_000).toISOString() }));
    expect(assess(signed(payload()), retired).status).toBe('REJECTED');
    // Signed before it was retired: still fine.
    expect(assess(signed(payload({ issuedAt: new Date(Date.now() - 120_000).toISOString() })), retired).verification.keyCertified).toBe(true);
  });
});

describe('Verify using EduVault', () => {
  it('is switched off until EduBridge has its own copy of the root key', async () => {
    env.EDUVAULT_ROOT_PUBLIC_KEY = '';
    const res = await request(app).post('/api/eduvault/requests').set('Authorization', token);
    expect(res.status).toBe(503);
    env.EDUVAULT_ROOT_PUBLIC_KEY = raw(ROOT);
  });

  it('requires education details before starting', async () => {
    const res = await request(app).post('/api/eduvault/requests').set('Authorization', token);
    expect(res.status).toBe(400);
    await request(app)
      .patch('/api/profile/me')
      .set('Authorization', token)
      .send({ education: { institutionName: 'Krishna Valley College of Engineering', university: 'Coastal Technological University', rollNumber: '21kv1a0542' } });
  });

  it('imports a validly signed, matching marksheet as verified', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(signed(payload()));
    const res = await complete({ state, code: 'x'.repeat(43) });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.outcome).toBe('VERIFIED');
    const doc = res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    expect(doc.source).toBe('EDUVAULT');
    expect(doc.status).toBe('VERIFIED');
    expect(doc.verification.signatureValid).toBe(true);
    expect(doc.verification).toMatchObject({ keyCertified: true, keyPin: 'TRUSTED', keyCustody: 'INSTITUTION' });
    expect(doc.verification.transparency).toMatchObject({ keyLogged: true, documentLogged: true });
    expect(doc.verification.transparency.problem).toBeFalsy();
    expect(await TrustedKey.countDocuments({ institutionId: INSTITUTION_ID, status: 'TRUSTED', reason: 'FIRST_KEY' })).toBe(1);
    expect(doc.verification.consentReference).toBe('CNS-2026-TESTTEST');
    expect(doc.verification.checks.every((c: { match: boolean }) => c.match)).toBe(true);
    expect(doc.verification.fileHashMatches).toBe(true);
    expect(doc.mimeType).toBe('application/pdf');

    // The stored file is the signed PDF itself.
    const file = await request(app).get(`/api/documents/${doc.id}/file`).set('Authorization', token).buffer(true);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(Buffer.from(file.body).equals(MARKSHEET_PDF)).toBe(true);

    // The same callback cannot be replayed.
    const replay = await complete({ state, code: 'x'.repeat(43) });
    expect(replay.status).toBe(400);
  });

  it('rejects a tampered marksheet', async () => {
    const state = await startImport();
    const pkg = signed(payload());
    pkg.document.payload = { ...pkg.document.payload, percentage: 95 };
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(pkg);
    const res = await complete({ state, code: 'y'.repeat(43) });
    expect(res.body.outcome).toBe('REJECTED');
  });

  it('rejects a validly signed marksheet whose PDF was swapped', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(signed(payload(), privateKey, Buffer.from('%PDF-1.4\n% a different file\n%%EOF')));
    const res = await complete({ state, code: 'w'.repeat(43) });
    expect(res.body.outcome).toBe('REJECTED');
    const doc = res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    expect(doc.verification.signatureValid).toBe(true);
    expect(doc.verification.fileHashMatches).toBe(false);
  });

  it('flags a marksheet belonging to someone else for review', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(signed(payload({ student: { name: 'Divya Sri', rollNumber: '21KV1A0577' } })));
    const res = await complete({ state, code: 'z'.repeat(43) });
    expect(res.body.outcome).toBe('REVIEW_REQUIRED');
    const doc = res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    expect(doc.verification.checks.filter((c: { match: boolean }) => !c.match).map((c: { field: string }) => c.field)).toEqual(['Student name', 'Roll number']);
  });

  it('needs review when the issuer is no longer trusted', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'getIssuer').mockResolvedValue({ ...registry, status: 'SUSPENDED' });
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(signed(payload()));
    const res = await complete({ state, code: 'a'.repeat(43) });
    expect(res.body.outcome).toBe('REVIEW_REQUIRED');
  });

  describe('remembered college keys', () => {
    const next = newKey();
    const swapped = newKey();
    const importWith = async (pkg: RedeemResponse, issuer: IssuerRegistryEntry, code: string) => {
      const state = await startImport();
      vi.spyOn(vaultClient, 'getIssuer').mockResolvedValue(issuer);
      vi.spyOn(vaultClient, 'redeem').mockResolvedValue(pkg);
      const res = await complete({ state, code: code.repeat(43) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    };
    const pending = async () => (await request(app).get('/api/trusted-keys').set('Authorization', adminToken)).body.items.filter((k: { status: string }) => k.status === 'PENDING');

    it('holds a new college key for an admin, even when it is properly certified', async () => {
      const doc = await importWith(signed(payload(), next, MARKSHEET_PDF, 'KVCE-TEST-2'), withKeys(loggedKey(privateKey), loggedKey(next, 'KVCE-TEST-2')), 'e');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification).toMatchObject({ keyCertified: true, keyPin: 'NEW_KEY' });
      const list = await pending();
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ keyId: 'KVCE-TEST-2', state: 'NEW_KEY', documents: 1 });
    });

    it('trusts the new key once an admin approves it', async () => {
      const [k] = await pending();
      const ok = await request(app).patch(`/api/trusted-keys/${k.id}`).set('Authorization', adminToken).send({ status: 'TRUSTED', note: 'Confirmed by phone with the college' });
      expect(ok.status).toBe(200);
      expect(ok.body.key).toMatchObject({ status: 'TRUSTED', decidedBy: 'Admin' });
      const doc = await importWith(signed(payload(), next, MARKSHEET_PDF, 'KVCE-TEST-2'), withKeys(loggedKey(next, 'KVCE-TEST-2')), 'f');
      expect(doc.status).toBe('VERIFIED');
    });

    it('flags a different key under a key ID it already knows, and rejects a blocked key', async () => {
      const doc = await importWith(signed(payload(), swapped), withKeys(loggedKey(swapped)), 'g');
      expect(doc.verification.keyPin).toBe('CHANGED');
      expect(doc.status).toBe('REVIEW_REQUIRED');

      const [k] = await pending();
      expect(k.reason).toBe('KEY_CHANGED');
      await request(app).patch(`/api/trusted-keys/${k.id}`).set('Authorization', adminToken).send({ status: 'BLOCKED' });
      const again = await importWith(signed(payload(), swapped), withKeys(loggedKey(swapped)), 'h');
      expect(again.status).toBe('REJECTED');
    });

    it('only admins can see or decide college keys', async () => {
      expect((await request(app).get('/api/trusted-keys').set('Authorization', token)).status).toBe(403);
    });
  });

  describe('public transparency log (Model B)', () => {
    const importOnce = async (pkg: RedeemResponse, code: string) => {
      const state = await startImport();
      vi.spyOn(vaultClient, 'redeem').mockResolvedValue(pkg);
      const res = await complete({ state, code: code.repeat(43) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    };
    const witness = async () => (await request(app).get('/api/eduvault-log').set('Authorization', adminToken)).body;
    const reset = () => request(app).post('/api/eduvault-log/reset').set('Authorization', adminToken);

    it('remembers the last log state it checked', async () => {
      const w = await witness();
      expect(w.treeSize).toBe(log.leaves.length);
      expect(w.logPublicKey).toBe(raw(log.key));
      expect(w.alarm).toBeUndefined();
    });

    it('sends a marksheet that is missing from the log to review', async () => {
      const doc = await importOnce(signed(payload({ documentId: 'EVM-2026-000777' }), privateKey, MARKSHEET_PDF, 'KVCE-TEST-1', false), 'i');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification.transparency).toMatchObject({ keyLogged: true, documentLogged: false, problem: 'NOT_LOGGED' });
    });

    it('raises an alarm when EduVault rewrites its history', async () => {
      const original = [...log.entries];
      log.entries[0] = { type: 'KEY_RETIRED', institutionId: INSTITUTION_ID, keyId: 'rewritten', retiredAt: new Date(0).toISOString() };
      const doc = await importOnce(signed(payload()), 'j');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification.transparency.problem).toBe('FORKED');
      expect((await witness()).alarm).toMatchObject({ reason: 'FORKED' });

      // The alarm stays, even if EduVault shows the old history again, until an admin resets it.
      log.entries = original;
      expect((await importOnce(signed(payload()), 'k')).verification.transparency.problem).toBe('FORKED');
      expect((await reset()).status).toBe(200);
      expect((await importOnce(signed(payload()), 'l')).status).toBe('VERIFIED');
    });

    it('raises an alarm when the log key changes', async () => {
      const oldKey = log.key;
      log.key = newKey();
      expect((await importOnce(signed(payload()), 'm')).verification.transparency.problem).toBe('LOG_KEY_CHANGED');
      log.key = oldKey;
      await reset();
    });

    it('raises an alarm when entries disappear', async () => {
      await importOnce(signed(payload()), 'n');
      const removed = log.entries.pop()!;
      expect((await importOnce(signed(payload(), privateKey, MARKSHEET_PDF, 'KVCE-TEST-1', false), 'o')).verification.transparency.problem).toBe('SHRUNK');
      log.entries.push(removed);
      await reset();
    });

    it('rejects a marksheet whose revocation EduVault hides, using its own verified copy of the log', async () => {
      const pkg = signed(payload({ documentId: 'EVM-2026-000901' }));
      log.add({ type: 'MARKSHEET_REVOKED', institutionId: INSTITUTION_ID, documentId: 'EVM-2026-000901', documentHash: pkg.document.signature.documentHash });
      // EduVault still answers "ISSUED".
      const doc = await importOnce(pkg, 'x');
      expect(pkg.document.status).toBe('ISSUED');
      expect(doc.status).toBe('REJECTED');
      expect(doc.verification.transparency).toMatchObject({ revokedInLog: true });
    });

    it('rejects a marksheet signed after a retirement that only the log shows', async () => {
      const k9 = newKey();
      const key9 = loggedKey(k9, 'KVCE-TEST-9');
      log.add({ type: 'KEY_RETIRED', institutionId: INSTITUTION_ID, keyId: 'KVCE-TEST-9', retiredAt: new Date(Date.now() - 3600_000).toISOString() });
      // The registry still shows the key as active.
      vi.spyOn(vaultClient, 'getIssuer').mockResolvedValue(withKeys(key9));
      const doc = await importOnce(signed(payload({ documentId: 'EVM-2026-000902' }), k9, MARKSHEET_PDF, 'KVCE-TEST-9'), 'y');
      expect(doc.status).toBe('REJECTED');
      expect(doc.verification.transparency.keyRetiredInLog).toBeTruthy();
    });

    it('raises an alarm when the entries served do not rebuild the signed log', async () => {
      const pkg = signed(payload({ documentId: 'EVM-2026-000903' }));
      // A split view: the signed root covers the real entries, but different entries are served.
      log.served = log.entries.map((e, i) => (i === log.entries.length - 1 ? { ...e, documentId: 'EVM-2026-999999' } as LogEntryData : e));
      const doc = await importOnce(pkg, 'z');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification.transparency.problem).toBe('BAD_ENTRIES');
      expect((await witness()).alarm).toMatchObject({ reason: 'BAD_ENTRIES' });
      log.served = null;
      await reset();
      expect((await importOnce(pkg, 'A')).status).toBe('VERIFIED');
    });

    it('reports the service as unavailable when the log cannot be reached', async () => {
      vi.spyOn(vaultClient, 'getTreeHead').mockRejectedValue(new AppError(503, 'EDUVAULT_UNAVAILABLE', 'down'));
      expect((await importOnce(signed(payload()), 'p')).status).toBe('SERVICE_UNAVAILABLE');
    });

    it('skips the log check when it is switched off', async () => {
      env.EDUVAULT_TRANSPARENCY_LOG = 'off';
      const doc = await importOnce(signed(payload({ documentId: 'EVM-2026-000888' }), privateKey, MARKSHEET_PDF, 'KVCE-TEST-1', false), 'q');
      expect(doc.status).toBe('VERIFIED');
      expect(doc.verification.transparency).toBeFalsy();
      env.EDUVAULT_TRANSPARENCY_LOG = 'on';
    });

    it('only admins can see or reset the witness', async () => {
      expect((await request(app).get('/api/eduvault-log').set('Authorization', token)).status).toBe(403);
      expect((await request(app).post('/api/eduvault-log/reset').set('Authorization', token)).status).toBe(403);
      // A check run by the admin saves the current state again.
      expect((await request(app).post('/api/eduvault-log/check').set('Authorization', adminToken)).status).toBe(200);
      expect(await LogWitness.countDocuments()).toBe(1);
    });
  });

  describe('blockchain anchors (Model C)', () => {
    const HOUR = 3600 * 1000;
    let anchors: ChainAnchor[] = [];
    const anchorAt = (size: number, ago: number, root = merkleRoot(log.leaves.slice(0, size), Hb)): ChainAnchor => ({
      index: anchors.length,
      treeSize: size,
      rootHash: root,
      timestamp: new Date(Date.now() - ago).toISOString(),
    });
    const importOnce = async (pkg: RedeemResponse, code: string) => {
      const state = await startImport();
      vi.spyOn(vaultClient, 'redeem').mockResolvedValue(pkg);
      const res = await complete({ state, code: code.repeat(43) });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    };
    const set = (...list: ChainAnchor[]) => {
      anchors = list.map((a, index) => ({ ...a, index }));
    };

    beforeEach(() => {
      env.CHAIN_RPC_URL = 'http://chain.test';
      env.ANCHOR_CONTRACT = `0x${'1'.repeat(40)}`;
      vi.spyOn(chainClient, 'count').mockImplementation(async () => anchors.length);
      vi.spyOn(chainClient, 'at').mockImplementation(async (i) => anchors[i]);
    });
    afterAll(() => {
      env.CHAIN_RPC_URL = '';
      env.ANCHOR_CONTRACT = '';
    });

    it('shows when a marksheet was anchored on the chain', async () => {
      const pkg = signed(payload({ documentId: 'EVM-2026-001001', issuedAt: new Date(Date.now() - 2 * HOUR).toISOString() }));
      set(anchorAt(log.leaves.length, HOUR));
      const doc = await importOnce(pkg, 'r');
      expect(doc.status).toBe('VERIFIED');
      expect(doc.verification.chain).toMatchObject({ anchorCount: 1, anchoredAt: anchors[0].timestamp, pending: false });
      expect(doc.verification.chain.problem).toBeFalsy();
    });

    it('catches a backdated marksheet that is missing from the anchor made after its date', async () => {
      // An attacker controls EduVault and a stolen key: the forged marksheet is logged now, but dated three days ago.
      const before = log.leaves.length;
      const pkg = signed(payload({ documentId: 'EVM-2026-001002', issuedAt: new Date(Date.now() - 72 * HOUR).toISOString() }));
      set(anchorAt(before, 48 * HOUR), anchorAt(log.leaves.length, 0));
      const doc = await importOnce(pkg, 's');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification.chain).toMatchObject({ problem: 'BACKDATED', dueAnchorAt: anchors[0].timestamp });
    });

    it('accepts a just-issued marksheet that is not anchored yet', async () => {
      const before = log.leaves.length;
      const pkg = signed(payload({ documentId: 'EVM-2026-001003' }));
      set(anchorAt(before, 0.2 * HOUR));
      const doc = await importOnce(pkg, 't');
      expect(doc.status).toBe('VERIFIED');
      expect(doc.verification.chain).toMatchObject({ pending: true });
    });

    it('catches a log that differs from the anchored one, even without earlier visits', async () => {
      const pkg = signed(payload({ documentId: 'EVM-2026-001004' }));
      set(anchorAt(log.leaves.length - 1, HOUR, 'ab'.repeat(32)));
      expect((await importOnce(pkg, 'u')).verification.chain.problem).toBe('CHAIN_MISMATCH');
      set(anchorAt(log.leaves.length + 5, HOUR, 'cd'.repeat(32)));
      expect((await importOnce(pkg, 'v')).verification.chain.problem).toBe('BEHIND_CHAIN');
    });

    it('flags EduVault when its log grew but anchoring stopped', async () => {
      const pkg = signed(payload({ documentId: 'EVM-2026-001005' }));
      set(anchorAt(log.leaves.length - 1, 3 * HOUR));
      const doc = await importOnce(pkg, 'B');
      expect(doc.status).toBe('REVIEW_REQUIRED');
      expect(doc.verification.chain.problem).toBe('STALE_ANCHOR');
    });

    it('reports the service as unavailable when the chain cannot be reached', async () => {
      vi.spyOn(chainClient, 'count').mockRejectedValue(new Error('RPC down'));
      expect((await importOnce(signed(payload()), 'w')).status).toBe('SERVICE_UNAVAILABLE');
    });
  });

  it('records service unavailable when the registry cannot be reached', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'getIssuer').mockRejectedValue(new AppError(503, 'EDUVAULT_UNAVAILABLE', 'down'));
    vi.spyOn(vaultClient, 'redeem').mockResolvedValue(signed(payload()));
    const res = await complete({ state, code: 'b'.repeat(43) });
    expect(res.body.outcome).toBe('SERVICE_UNAVAILABLE');
  });

  it('passes on EduVault errors such as an expired reference', async () => {
    const state = await startImport();
    vi.spyOn(vaultClient, 'redeem').mockRejectedValue(new VaultError(400, 'INVALID_GRANT', 'The sharing reference is invalid, has expired or has already been used'));
    const res = await complete({ state, code: 'c'.repeat(43) });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/expired/);
  });

  it('handles a declined request', async () => {
    const state = await startImport();
    const res = await complete({ state, error: 'access_denied' });
    expect(res.body.outcome).toBe('DECLINED');
  });

  it('rejects an unknown state value', async () => {
    const res = await complete({ state: 'not-a-real-state-value', code: 'd'.repeat(43) });
    expect(res.status).toBe(400);
  });

  it('a new upload replaces the EduVault marksheet and clears its verification', async () => {
    const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF');
    const res = await request(app)
      .post('/api/applications/current/documents')
      .set('Authorization', token)
      .field('type', 'MARKSHEET')
      .attach('file', PDF, { filename: 'marksheet.pdf', contentType: 'application/pdf' });
    const doc = res.body.application.documents.find((d: { type: string }) => d.type === 'MARKSHEET');
    expect(doc.source).toBe('UPLOAD');
    expect(doc.status).toBe('PENDING');
    expect(doc.verification).toBeUndefined();
  });
});
