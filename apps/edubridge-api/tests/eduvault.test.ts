import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalJson,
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

const registry: IssuerRegistryEntry = {
  institutionId: INSTITUTION_ID,
  name: 'Krishna Valley College of Engineering (Test)',
  university: 'Coastal Technological University (Test)',
  code: 'KVCE-TEST',
  status: 'ACTIVE',
  keys: [registryKey(privateKey)],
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

function signed(p: MarksheetPayload, key = privateKey, pdf = MARKSHEET_PDF, keyId = 'KVCE-TEST-1'): RedeemResponse {
  const documentHash = crypto.createHash('sha256').update(canonicalJson(p)).digest('hex');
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
      const doc = await importWith(signed(payload(), next, MARKSHEET_PDF, 'KVCE-TEST-2'), withKeys(registryKey(privateKey), registryKey(next, 'KVCE-TEST-2')), 'e');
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
      const doc = await importWith(signed(payload(), next, MARKSHEET_PDF, 'KVCE-TEST-2'), withKeys(registryKey(next, 'KVCE-TEST-2')), 'f');
      expect(doc.status).toBe('VERIFIED');
    });

    it('flags a different key under a key ID it already knows, and rejects a blocked key', async () => {
      const doc = await importWith(signed(payload(), swapped), withKeys(registryKey(swapped)), 'g');
      expect(doc.verification.keyPin).toBe('CHANGED');
      expect(doc.status).toBe('REVIEW_REQUIRED');

      const [k] = await pending();
      expect(k.reason).toBe('KEY_CHANGED');
      await request(app).patch(`/api/trusted-keys/${k.id}`).set('Authorization', adminToken).send({ status: 'BLOCKED' });
      const again = await importWith(signed(payload(), swapped), withKeys(registryKey(swapped)), 'h');
      expect(again.status).toBe('REJECTED');
    });

    it('only admins can see or decide college keys', async () => {
      expect((await request(app).get('/api/trusted-keys').set('Authorization', token)).status).toBe(403);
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
