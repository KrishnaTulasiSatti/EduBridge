import crypto from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canonicalJson,
  keyRegistrationMessage,
  leafHashOf,
  verifyConsistency,
  verifyInclusion,
  type IssuerRegistryEntry,
  type RedeemResponse,
  type SignedTreeHead,
} from '@eduvault/shared';
import { createApp } from '../src/app';
import { connectDB, disconnectDB } from '../src/config/db';
import { env } from '../src/config/env';
import { AuditLog } from '../src/modules/audit/audit.model';
import { Institution } from '../src/modules/institutions/institution.model';
import { migrateLegacyKeys } from '../src/modules/institutions/signingKeys.service';
import { AnchorRecord, anchorNow, setAnchorContractForTests } from '../src/modules/transparency/anchor';
import { LogEntry, appendLog, currentTree, reconcileLog } from '../src/modules/transparency/log';
import { testOutbox } from '../src/modules/mail/mailer';
import { DEMO_PASSWORD, TEST_ROOT, collegeKeys, makeCertificate, rawPublicKey, seedDemoData, signHex, signText } from './fixtures';

const app = createApp();
const REDIRECT = 'http://localhost:5173/dashboard/eduvault/callback';
const partnerAuth = `Basic ${Buffer.from(`${env.EDUBRIDGE_CLIENT_ID}:${env.EDUBRIDGE_CLIENT_SECRET}`).toString('base64')}`;

async function login(email: string, password = DEMO_PASSWORD) {
  const res = await request(app).post('/api/auth/login').send({ email, password });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return `Bearer ${res.body.accessToken}`;
}

const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n% Semester 5 marksheet (test)\ntrailer<<>>\n%%EOF');
const PDF_V2 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n% corrected copy\ntrailer<<>>\n%%EOF');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);

const marksheetFields = (studentRecordId: string, semester = 5): Record<string, string> => ({
  studentRecordId,
  semester: String(semester),
  academicYear: '2025-26',
  examSession: 'November 2025',
  result: 'PASS',
  percentage: '81.5',
});

/** Sends marksheet details as multipart form fields, with an optional file. */
function sendMarksheet(method: 'post' | 'put', path: string, token: string, fields: Record<string, string>, file?: { buf: Buffer; name: string; type: string }) {
  let r = request(app)[method](path).set('Authorization', token);
  for (const [k, v] of Object.entries(fields)) r = r.field(k, v);
  if (file) r = r.attach('file', file.buf, { filename: file.name, contentType: file.type });
  return r;
}
const pdf = (buf = PDF) => ({ buf, name: 'semester-5.pdf', type: 'application/pdf' });

/** Issues a draft the way the website does: prepare on the server, sign in the "browser" with the college key. */
async function issue(id: string, token: string, key = collegeKeys.get('KVCE-TEST')!) {
  const prep = await request(app).post(`/api/issuer/marksheets/${id}/prepare`).set('Authorization', token);
  if (prep.status !== 200) return prep;
  return request(app).post(`/api/issuer/marksheets/${id}/issue`).set('Authorization', token).send({ signature: signHex(prep.body.documentHash, key) });
}

/** Checks a key certificate against the root public key, as a partner would. */
function certificateValid(cert: { payload: object; signature: string }) {
  const hash = crypto.createHash('sha256').update(canonicalJson(cert.payload)).digest('hex');
  return crypto.verify(null, Buffer.from(hash, 'hex'), crypto.createPublicKey(TEST_ROOT), Buffer.from(cert.signature, 'base64'));
}

let admin: string;
let issuer: string;
let student: string;
let seededRecordId: string;

let firstHead: SignedTreeHead;

beforeAll(async () => {
  await connectDB('');
  await seedDemoData();
  // The seeded key was certified directly in the database, so start-up catch-up logs it.
  expect(await reconcileLog()).toBe(1);
  firstHead = (await request(app).get('/api/log/sth')).body;
  [admin, issuer, student] = await Promise.all([login('admin@eduvault.test'), login('registrar@kvce.test'), login('student@edubridge.test')]);
  const list = await request(app).get('/api/issuer/students').set('Authorization', issuer);
  seededRecordId = list.body.items.find((r: { rollNumber: string }) => r.rollNumber === '21KV1A0542').id;
});
afterAll(async () => {
  await disconnectDB();
});

describe('institution onboarding', () => {
  it('registers an institution as pending and blocks sign-in until approved', async () => {
    const reg = await request(app)
      .post('/api/auth/register/institution')
      .send({
        fullName: 'Lakshmi Rao',
        designation: 'Registrar',
        email: 'registrar@hill.test',
        password: 'Strong@123',
        institution: { name: 'Hillside College (Test)', university: 'Test University', code: 'hill-test', city: 'Guntur', state: 'Andhra Pradesh' },
        acceptTerms: true,
      });
    expect(reg.status).toBe(201);
    expect(reg.body.pendingApproval).toBe(true);
    expect(reg.body.accessToken).toBeNull();

    const blocked = await request(app).post('/api/auth/login').send({ email: 'registrar@hill.test', password: 'Strong@123' });
    expect(blocked.status).toBe(403);

    const list = await request(app).get('/api/admin/institutions?status=PENDING').set('Authorization', admin);
    const hill = list.body.items.find((i: { code: string }) => i.code === 'HILL-TEST');
    expect(hill.signingKey).toBeUndefined();

    const approved = await request(app).patch(`/api/admin/institutions/${hill.id}/status`).set('Authorization', admin).send({ status: 'ACTIVE' });
    expect(approved.status).toBe(200);
    // EduVault no longer makes a key for the college: the college creates its own.
    expect(approved.body.institution.signingKey).toBeUndefined();

    await login('registrar@hill.test', 'Strong@123');
  });

  it('only admins can approve institutions', async () => {
    const res = await request(app).get('/api/admin/institutions').set('Authorization', issuer);
    expect(res.status).toBe(403);
  });
});

describe('college-held signing keys', () => {
  const hillKey = crypto.generateKeyPairSync('ed25519').privateKey;
  let hillToken = '';
  let hillId = '';
  let keyId = '';

  const register = (priv: crypto.KeyObject, proofKey = priv) => {
    const publicKey = rawPublicKey(priv);
    return request(app)
      .post('/api/issuer/signing-keys')
      .set('Authorization', hillToken)
      .send({ publicKey, proof: signText(keyRegistrationMessage(hillId, publicKey), proofKey) });
  };
  const certify = (cert: object, id = keyId) =>
    request(app).post(`/api/admin/institutions/${hillId}/keys/${id}/certificate`).set('Authorization', admin).send(cert);

  it('registers a key only with proof that the college holds its private key', async () => {
    hillToken = await login('registrar@hill.test', 'Strong@123');
    hillId = (await Institution.findOne({ code: 'HILL-TEST' }))!.id;

    const wrongProof = await register(hillKey, crypto.generateKeyPairSync('ed25519').privateKey);
    expect(wrongProof.status).toBe(400);

    const res = await register(hillKey);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.key).toMatchObject({ status: 'AWAITING_CERTIFICATE', custody: 'INSTITUTION', publicKey: rawPublicKey(hillKey) });
    keyId = res.body.key.keyId;

    // Not published, and cannot sign, until the root certifies it.
    const reg = await request(app).get(`/api/registry/issuers/${hillId}`);
    expect(reg.body.keys).toHaveLength(0);
    expect((await register(hillKey)).status).toBe(409);
  });

  it('accepts only a certificate signed by the root key that describes the key exactly', async () => {
    const inst = (await Institution.findOne({ code: 'HILL-TEST' }))!;
    const key = { keyId, publicKey: rawPublicKey(hillKey), custody: 'INSTITUTION' as const };

    const fakeRoot = await certify(makeCertificate(inst, key, { root: crypto.generateKeyPairSync('ed25519').privateKey }));
    expect(fakeRoot.status).toBe(400);
    const otherKey = await certify(makeCertificate(inst, { ...key, publicKey: rawPublicKey(crypto.generateKeyPairSync('ed25519').privateKey) }));
    expect(otherKey.status).toBe(400);
    const tooLong = await certify(makeCertificate(inst, key, { validTo: new Date(Date.now() + 5 * 365 * 24 * 3600 * 1000) }));
    expect(tooLong.status).toBe(400);
    const notAdmin = await request(app).post(`/api/admin/institutions/${hillId}/keys/${keyId}/certificate`).set('Authorization', hillToken).send(makeCertificate(inst, key));
    expect(notAdmin.status).toBe(403);

    const ok = await certify(makeCertificate(inst, key));
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.key.status).toBe('ACTIVE');

    const reg = await request(app).get(`/api/registry/issuers/${hillId}`);
    const published = (reg.body as IssuerRegistryEntry).keys[0];
    expect(published.publicKey).toBe(rawPublicKey(hillKey));
    expect(certificateValid(published.certificate!)).toBe(true);

    const root = await request(app).get('/api/registry/root');
    expect(root.body).toMatchObject({ configured: true, publicKey: rawPublicKey(TEST_ROOT) });
  });

  it('rotates keys: a newly certified key retires the old one', async () => {
    const next = crypto.generateKeyPairSync('ed25519').privateKey;
    const res = await register(next);
    expect(res.status).toBe(201);
    const inst = (await Institution.findOne({ code: 'HILL-TEST' }))!;
    const cert = await certify(makeCertificate(inst, { keyId: res.body.key.keyId, publicKey: rawPublicKey(next), custody: 'INSTITUTION' }), res.body.key.keyId);
    expect(cert.status).toBe(200);

    const keys = await request(app).get('/api/issuer/signing-keys').set('Authorization', hillToken);
    const byId = Object.fromEntries(keys.body.items.map((k: { keyId: string; status: string }) => [k.keyId, k.status]));
    expect(byId[keyId]).toBe('RETIRED');
    expect(byId[res.body.key.keyId]).toBe('ACTIVE');
  });

  it('retires old server-held keys and deletes their private keys', async () => {
    const pem = crypto.createPublicKey(crypto.generateKeyPairSync('ed25519').privateKey).export({ type: 'spki', format: 'pem' }).toString();
    const { insertedId } = await Institution.collection.insertOne({
      name: 'Old College (Test)',
      university: 'Test University',
      code: 'OLD-TEST',
      city: 'Guntur',
      state: 'Andhra Pradesh',
      status: 'ACTIVE',
      createdAt: new Date(),
      updatedAt: new Date(),
      signingKeys: [{ keyId: 'OLD-1', algorithm: 'Ed25519', publicKeyPem: pem, encryptedPrivateKey: 'v1.secret', fingerprint: 'AAAA', createdAt: new Date() }],
    });
    expect(await migrateLegacyKeys()).toBe(1);
    expect(await migrateLegacyKeys()).toBe(0);
    const raw = await Institution.collection.findOne({ _id: insertedId });
    const key = raw!.signingKeys[0];
    expect(key.encryptedPrivateKey).toBeUndefined();
    expect(key).toMatchObject({ status: 'RETIRED', custody: 'EDUVAULT' });
    expect(key.publicKey).toHaveLength(43);
  });
});

describe('enrolment and activation codes', () => {
  let code = '';

  it('enrols a student and returns a one-time activation code', async () => {
    const res = await request(app)
      .post('/api/issuer/students')
      .set('Authorization', issuer)
      .send({ fullName: 'Divya Sri', rollNumber: '21kv1a0577', programme: 'B.Tech ECE', admissionYear: 2023, email: 'Divya@Student.test' });
    expect(res.status).toBe(201);
    expect(res.body.student.rollNumber).toBe('21KV1A0577');
    expect(res.body.student.email).toBe('divya@student.test');
    expect(res.body.activationCode).toMatch(/^[A-Z0-9]{5}-[A-Z0-9]{5}$/);
    expect(res.body).toMatchObject({ email: 'divya@student.test', emailed: true });
    code = res.body.activationCode;

    const mail = testOutbox.at(-1)!;
    expect(mail.to).toBe('divya@student.test');
    expect(mail.subject).toContain('Krishna Valley College of Engineering (Test)');
    expect(mail.text).toContain(code);
    expect(mail.html).toContain(code);
  });

  it('needs the student’s email to enrol', async () => {
    const res = await request(app)
      .post('/api/issuer/students')
      .set('Authorization', issuer)
      .send({ fullName: 'No Email', rollNumber: '21KV1A0590', programme: 'B.Tech ECE', admissionYear: 2023 });
    expect(res.status).toBe(400);
    expect(res.body.error.details.email).toBeTruthy();
  });

  it('emails a new code (to a corrected address) and the old code stops working', async () => {
    const enrol = await request(app)
      .post('/api/issuer/students')
      .set('Authorization', issuer)
      .send({ fullName: 'Manoj Varma', rollNumber: '21KV1A0591', programme: 'B.Tech Civil', admissionYear: 2023, email: 'manoj.old@student.test' });
    const oldCode = enrol.body.activationCode;

    const renew = await request(app)
      .post(`/api/issuer/students/${enrol.body.student.id}/activation-code`)
      .set('Authorization', issuer)
      .send({ email: 'manoj@student.test' });
    expect(renew.status).toBe(200);
    expect(renew.body).toMatchObject({ email: 'manoj@student.test', emailed: true });
    expect(renew.body.activationCode).not.toBe(oldCode);
    expect(testOutbox.at(-1)!.to).toBe('manoj@student.test');
    expect(testOutbox.at(-1)!.text).toContain(renew.body.activationCode);

    const old = await request(app)
      .post('/api/auth/register/student')
      .send({ fullName: 'Manoj Varma', email: 'manoj@student.test', password: 'Strong@123', activationCode: oldCode, acceptTerms: true });
    expect(old.status).toBe(400);
  });

  it('will not send a new code to a student who already activated', async () => {
    const res = await request(app).post(`/api/issuer/students/${seededRecordId}/activation-code`).set('Authorization', issuer).send({ email: 'rahul@student.test' });
    expect(res.status).toBe(409);
  });

  it('rejects a duplicate roll number', async () => {
    const res = await request(app)
      .post('/api/issuer/students')
      .set('Authorization', issuer)
      .send({ fullName: 'Someone Else', rollNumber: '21KV1A0577', programme: 'B.Tech ECE', admissionYear: 2023, email: 'someone@student.test' });
    expect(res.status).toBe(400);
  });

  it('lets the student register once with the code (case and dash insensitive)', async () => {
    const body = { fullName: 'Divya Sri', email: 'divya@student.test', password: 'Strong@123', activationCode: code.toLowerCase().replace('-', ''), acceptTerms: true };
    const res = await request(app).post('/api/auth/register/student').send(body);
    expect(res.status).toBe(201);
    expect(res.body.accessToken).toBeTruthy();

    const again = await request(app).post('/api/auth/register/student').send({ ...body, email: 'other@student.test' });
    expect(again.status).toBe(400);
  });

  it('rejects an unknown code', async () => {
    const res = await request(app)
      .post('/api/auth/register/student')
      .send({ fullName: 'Nobody', email: 'nobody@student.test', password: 'Strong@123', activationCode: 'ABCDE-FGHJK', acceptTerms: true });
    expect(res.status).toBe(400);
  });
});

describe('issuing and signatures', () => {
  let draftId = '';
  let issuedId = '';

  it('creates a draft from an uploaded PDF and lets it be edited or the PDF replaced', async () => {
    const res = await sendMarksheet('post', '/api/issuer/marksheets', issuer, marksheetFields(seededRecordId), pdf());
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.marksheet.status).toBe('DRAFT');
    expect(res.body.marksheet.percentage).toBe(81.5);
    expect(res.body.marksheet.file.sha256).toBe(crypto.createHash('sha256').update(PDF).digest('hex'));
    draftId = res.body.marksheet.id;

    const upd = await sendMarksheet('put', `/api/issuer/marksheets/${draftId}`, issuer, { ...marksheetFields(seededRecordId), percentage: '' });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.marksheet.percentage).toBeUndefined();
    expect(upd.body.marksheet.file.sha256).toBe(res.body.marksheet.file.sha256);

    const replaced = await sendMarksheet('put', `/api/issuer/marksheets/${draftId}`, issuer, marksheetFields(seededRecordId), pdf(PDF_V2));
    expect(replaced.body.marksheet.file.sha256).toBe(crypto.createHash('sha256').update(PDF_V2).digest('hex'));

    const file = await request(app).get(`/api/issuer/marksheets/${draftId}/file`).set('Authorization', issuer).buffer(true);
    expect(file.headers['content-type']).toBe('application/pdf');
    expect(Buffer.from(file.body).equals(PDF_V2)).toBe(true);
  });

  it('requires a PDF and rejects other file types', async () => {
    const none = await sendMarksheet('post', '/api/issuer/marksheets', issuer, marksheetFields(seededRecordId, 6));
    expect(none.status).toBe(400);
    const png = await sendMarksheet('post', '/api/issuer/marksheets', issuer, marksheetFields(seededRecordId, 6), { buf: PNG, name: 'fake.pdf', type: 'application/pdf' });
    expect(png.status).toBe(400);
    const badPct = await sendMarksheet('post', '/api/issuer/marksheets', issuer, { ...marksheetFields(seededRecordId, 6), percentage: '120' }, pdf());
    expect(badPct.status).toBe(400);
  });

  it('students cannot see drafts', async () => {
    const res = await request(app).get('/api/me/marksheets').set('Authorization', student);
    expect(res.body.items).toHaveLength(0);
  });

  it('refuses a signature that was not made with the college’s active key', async () => {
    const prep = await request(app).post(`/api/issuer/marksheets/${draftId}/prepare`).set('Authorization', issuer);
    expect(prep.status, JSON.stringify(prep.body)).toBe(200);
    expect(prep.body.keyId).toBe('KVCE-TEST-TEST-1');
    const wrong = crypto.generateKeyPairSync('ed25519').privateKey;
    const res = await request(app).post(`/api/issuer/marksheets/${draftId}/issue`).set('Authorization', issuer).send({ signature: signHex(prep.body.documentHash, wrong) });
    expect(res.status).toBe(400);

    // Editing the draft throws away the prepared record, so an old signature no longer fits.
    const signature = signHex(prep.body.documentHash, collegeKeys.get('KVCE-TEST')!);
    await sendMarksheet('put', `/api/issuer/marksheets/${draftId}`, issuer, marksheetFields(seededRecordId));
    const stale = await request(app).post(`/api/issuer/marksheets/${draftId}/issue`).set('Authorization', issuer).send({ signature });
    expect(stale.status).toBe(409);
  });

  it('issues the marksheet with a signature that verifies against the registry key', async () => {
    const res = await issue(draftId, issuer);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const m = res.body.marksheet;
    expect(m.status).toBe('ISSUED');
    expect(m.documentId).toMatch(/^EVM-\d{4}-\d{6}$/);
    issuedId = m.id;

    const twice = await issue(draftId, issuer);
    expect(twice.status).toBe(409);
    const edit = await sendMarksheet('put', `/api/issuer/marksheets/${draftId}`, issuer, marksheetFields(seededRecordId), pdf());
    expect(edit.status).toBe(409);

    const reg = await request(app).get(`/api/registry/issuers/${m.institution.id}`);
    const entry = reg.body as IssuerRegistryEntry;
    const key = entry.keys.find((k) => k.keyId === m.signature.keyId)!;
    expect(key.fingerprint).toBe(m.signature.keyFingerprint);

    const mine = await request(app).get(`/api/me/marksheets/${issuedId}`).set('Authorization', student);
    expect(mine.status).toBe(200);
    const mineFile = await request(app).get(`/api/me/marksheets/${issuedId}/file`).set('Authorization', student);
    expect(mineFile.status).toBe(200);

    // Another student cannot download it.
    const other = await request(app)
      .post('/api/auth/login')
      .send({ email: 'divya@student.test', password: 'Strong@123' });
    const otherFile = await request(app).get(`/api/me/marksheets/${issuedId}/file`).set('Authorization', `Bearer ${other.body.accessToken}`);
    expect(otherFile.status).toBe(404);
  });

  it('never exposes private keys', async () => {
    const reg = await request(app).get('/api/registry/issuers');
    expect(JSON.stringify(reg.body)).not.toMatch(/PRIVATE|encryptedPrivateKey/);
    const list = await request(app).get('/api/admin/institutions').set('Authorization', admin);
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toMatch(/PRIVATE|encryptedPrivateKey/);
    const keys = await request(app).get('/api/admin/keys').set('Authorization', admin);
    expect(JSON.stringify(keys.body)).not.toMatch(/PRIVATE KEY|encryptedPrivateKey|encryptedSecretKey|secretKey/);
  });

  describe('consent and one-time sharing', () => {
    let requestId = '';

    const createRequest = async () => {
      const res = await request(app)
        .post('/api/partner/access-requests')
        .set('Authorization', partnerAuth)
        .send({ documentType: 'MARKSHEET', purpose: 'Verify the marksheet for application EB-2026-000001', reference: 'EB-2026-000001', redirectUri: REDIRECT, state: 'state-value-1234567890' });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      return res.body as { requestId: string; consentUrl: string };
    };

    it('rejects partners with a wrong secret or an unregistered redirect', async () => {
      const bad = await request(app)
        .post('/api/partner/access-requests')
        .set('Authorization', `Basic ${Buffer.from('edubridge:wrong-secret').toString('base64')}`)
        .send({ documentType: 'MARKSHEET', purpose: 'Verify the marksheet', redirectUri: REDIRECT, state: 'state-value-1234567890' });
      expect(bad.status).toBe(401);

      const evil = await request(app)
        .post('/api/partner/access-requests')
        .set('Authorization', partnerAuth)
        .send({ documentType: 'MARKSHEET', purpose: 'Verify the marksheet', redirectUri: 'https://evil.example/cb', state: 'state-value-1234567890' });
      expect(evil.status).toBe(400);
    });

    it('shows the consent screen with the student’s issued marksheets', async () => {
      const created = await createRequest();
      requestId = created.requestId;
      expect(created.consentUrl).toContain(`/consent/${requestId}`);

      const res = await request(app).get(`/api/consents/${requestId}`).set('Authorization', student);
      expect(res.status).toBe(200);
      expect(res.body.request.partner.name).toBe('EduBridge');
      expect(res.body.marksheets.map((m: { id: string }) => m.id)).toContain(issuedId);
    });

    it('does not let a student share someone else’s marksheet', async () => {
      const divya = await login('divya@student.test', 'Strong@123');
      const res = await request(app).post(`/api/consents/${requestId}/approve`).set('Authorization', divya).send({ marksheetId: issuedId });
      expect(res.status).toBe(400);
    });

    it('approves, then the partner redeems the reference exactly once and the signature verifies', async () => {
      const res = await request(app).post(`/api/consents/${requestId}/approve`).set('Authorization', student).send({ marksheetId: issuedId });
      expect(res.status).toBe(200);
      const url = new URL(res.body.redirectUrl);
      expect(`${url.origin}${url.pathname}`).toBe(REDIRECT);
      expect(url.searchParams.get('state')).toBe('state-value-1234567890');
      const code = url.searchParams.get('code')!;

      const redeemed = await request(app).post('/api/partner/documents/redeem').set('Authorization', partnerAuth).send({ code });
      expect(redeemed.status).toBe(200);
      const body = redeemed.body as RedeemResponse;
      expect(body.consentReference).toMatch(/^CNS-\d{4}-[A-Z0-9]{8}$/);
      expect(body.document.payload.student.rollNumber).toBe('21KV1A0542');
      expect(body.document.payload.testData).toBe(true);

      const reg = await request(app).get(`/api/registry/issuers/${body.document.payload.issuer.institutionId}`);
      const key = (reg.body as IssuerRegistryEntry).keys.find((k) => k.keyId === body.document.signature.keyId)!;
      expect(certificateValid(key.certificate!)).toBe(true);
      const hash = crypto.createHash('sha256').update(canonicalJson(body.document.payload)).digest('hex');
      expect(hash).toBe(body.document.signature.documentHash);
      const ok = crypto.verify(null, Buffer.from(hash, 'hex'), crypto.createPublicKey(key.publicKeyPem), Buffer.from(body.document.signature.signature, 'base64'));
      expect(ok).toBe(true);

      // Tampering with any field breaks the signature.
      const tampered = { ...body.document.payload, percentage: 99 };
      const tamperedHash = crypto.createHash('sha256').update(canonicalJson(tampered)).digest('hex');
      expect(tamperedHash).not.toBe(body.document.signature.documentHash);

      // The shared PDF is exactly the signed file.
      const sharedPdf = Buffer.from(body.document.fileBase64, 'base64');
      expect(sharedPdf.equals(PDF_V2)).toBe(true);
      expect(crypto.createHash('sha256').update(sharedPdf).digest('hex')).toBe(body.document.payload.file.sha256);

      const again = await request(app).post('/api/partner/documents/redeem').set('Authorization', partnerAuth).send({ code });
      expect(again.status).toBe(400);

      const history = await request(app).get('/api/me/consents').set('Authorization', student);
      expect(history.body.items[0].status).toBe('REDEEMED');

      const shared = await AuditLog.countDocuments({ action: 'DOCUMENT_SHARED' });
      expect(shared).toBe(1);
    });

    it('cannot answer a request twice', async () => {
      const res = await request(app).post(`/api/consents/${requestId}/deny`).set('Authorization', student);
      expect(res.status).toBe(409);
    });

    it('denying sends the student back with access_denied', async () => {
      const created = await createRequest();
      const res = await request(app).post(`/api/consents/${created.requestId}/deny`).set('Authorization', student);
      expect(new URL(res.body.redirectUrl).searchParams.get('error')).toBe('access_denied');
    });
  });

  it('revoked marksheets can no longer be chosen for sharing', async () => {
    const rev = await request(app).post(`/api/issuer/marksheets/${issuedId}/revoke`).set('Authorization', issuer).send({ reason: 'Marks entered incorrectly' });
    expect(rev.body.marksheet.status).toBe('REVOKED');
    const created = await request(app)
      .post('/api/partner/access-requests')
      .set('Authorization', partnerAuth)
      .send({ documentType: 'MARKSHEET', purpose: 'Verify the marksheet again', redirectUri: REDIRECT, state: 'state-value-abcdefghijk' });
    const screen = await request(app).get(`/api/consents/${created.body.requestId}`).set('Authorization', student);
    expect(screen.body.marksheets).toHaveLength(0);
  });

  it('a suspended institution cannot issue', async () => {
    const list = await request(app).get('/api/admin/institutions?search=KVCE').set('Authorization', admin);
    const kvce = list.body.items[0];
    await request(app).patch(`/api/admin/institutions/${kvce.id}/status`).set('Authorization', admin).send({ status: 'SUSPENDED' });
    const res = await sendMarksheet('post', '/api/issuer/marksheets', issuer, marksheetFields(seededRecordId, 7), pdf());
    expect(res.status).toBe(403);
    await request(app).patch(`/api/admin/institutions/${kvce.id}/status`).set('Authorization', admin).send({ status: 'ACTIVE' });
  });
});

describe('partner enrolment check', () => {
  const check = (body: object, auth = partnerAuth) => request(app).post('/api/partner/enrolments/check').set('Authorization', auth).send(body);

  it('confirms an enrolled roll number with the institution’s record', async () => {
    const issuers = await request(app).get('/api/registry/issuers');
    const kvce = issuers.body.items.find((i: { code: string }) => i.code === 'KVCE-TEST');
    const res = await check({ institutionId: kvce.institutionId, rollNumber: '21kv1a0542' });
    expect(res.status).toBe(200);
    expect(res.body.enrolled).toBe(true);
    expect(res.body.student).toMatchObject({ fullName: 'Rahul Kumar', rollNumber: '21KV1A0542' });
    expect(res.body.institution.code).toBe('KVCE-TEST');

    const missing = await check({ institutionId: kvce.institutionId, rollNumber: '21KV1A9999' });
    expect(missing.body.enrolled).toBe(false);
    expect(missing.body.student).toBeUndefined();
    expect(await AuditLog.countDocuments({ action: 'ENROLMENT_CHECKED' })).toBe(2);
  });

  it('requires partner credentials and a registered institution', async () => {
    expect((await check({ institutionId: 'x', rollNumber: '1' }, `Basic ${Buffer.from('edubridge:wrong').toString('base64')}`)).status).toBe(401);
    expect((await check({ institutionId: '64b000000000000000000000', rollNumber: '21KV1A0542' })).status).toBe(404);
  });
});

describe('transparency log (Model B)', () => {
  const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

  it('publishes a signed tree head', async () => {
    const { body } = await request(app).get('/api/log/sth');
    const sth = body as SignedTreeHead;
    expect(sth.head.treeSize).toBeGreaterThan(firstHead.head.treeSize);
    const digest = crypto.createHash('sha256').update(canonicalJson(sth.head)).digest();
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: sth.logPublicKey }, format: 'jwk' });
    expect(crypto.verify(null, digest, pub, Buffer.from(sth.signature, 'base64'))).toBe(true);
    expect(sth.logPublicKey).toBe(firstHead.logPublicKey);
  });

  it('logs certificates, retirements, issues and revocations, and nothing is missing', async () => {
    const { body } = await request(app).get('/api/log/entries?limit=200');
    const types = body.items.map((e: { data: { type: string } }) => e.data.type);
    for (const t of ['KEY_CERTIFIED', 'KEY_RETIRED', 'MARKSHEET_ISSUED', 'MARKSHEET_REVOKED']) expect(types).toContain(t);
    expect(body.items.map((e: { index: number }) => e.index)).toEqual(body.items.map((_: unknown, i: number) => i));
    expect(await reconcileLog()).toBe(0);
  });

  it('proves an issued marksheet is in the log, as a partner would check it', async () => {
    const m = (await request(app).get('/api/issuer/marksheets?status=REVOKED').set('Authorization', issuer)).body.items[0];
    const leaf = leafHashOf(
      { type: 'MARKSHEET_ISSUED', institutionId: m.institution.id, keyId: m.signature.keyId, documentId: m.documentId, documentHash: m.signature.documentHash },
      H,
    );
    const sth = (await request(app).get('/api/log/sth')).body as SignedTreeHead;
    const proof = (await request(app).get(`/api/log/proof/inclusion?leafHash=${leaf}&treeSize=${sth.head.treeSize}`)).body;
    expect(verifyInclusion(leaf, proof, sth.head.rootHash, H)).toBe(true);
    expect((await request(app).get(`/api/log/proof/inclusion?leafHash=${'0'.repeat(64)}`)).status).toBe(404);
    expect((await request(app).get('/api/log/proof/inclusion?leafHash=nothex')).status).toBe(400);
  });

  it('proves the log only grew since the first tree head', async () => {
    const sth = (await request(app).get('/api/log/sth')).body as SignedTreeHead;
    const { body } = await request(app).get(`/api/log/proof/consistency?first=${firstHead.head.treeSize}&second=${sth.head.treeSize}`);
    expect(verifyConsistency(firstHead.head.treeSize, sth.head.treeSize, firstHead.head.rootHash, sth.head.rootHash, body.path, H)).toBe(true);
  });

  it('entries cannot be changed or removed', async () => {
    await expect(LogEntry.updateOne({ index: 0 }, { $set: { leafHash: 'x' } })).rejects.toThrow(/immutable/);
    await expect(LogEntry.deleteOne({ index: 0 })).rejects.toThrow(/immutable/);
  });
});

describe('blockchain anchoring (Model C)', () => {
  /** Behaves like EduVaultAnchor.sol: anchors only grow, each gets a block time. */
  const chain: { treeSize: number; rootHash: string; timestamp: number }[] = [];
  const fake = {
    anchorCount: async () => BigInt(chain.length),
    latest: async () => {
      const a = chain.at(-1)!;
      return { treeSize: BigInt(a.treeSize), timestamp: BigInt(a.timestamp), rootHash: a.rootHash };
    },
    anchor: async (treeSize: number, rootHash: string) => {
      if (chain.length && treeSize <= chain.at(-1)!.treeSize) throw new Error('LogMustGrow');
      chain.push({ treeSize, rootHash, timestamp: Math.floor(Date.now() / 1000) });
      return { wait: async () => ({ hash: `0x${'ab'.repeat(32)}`, blockNumber: chain.length, gasUsed: 76176n, logs: [chain.length - 1] }) };
    },
    parseAnchored: (r: { logs: unknown[] }) => ({ index: r.logs[0] as number, timestamp: chain[r.logs[0] as number].timestamp }),
  };

  it('anchors the log only when it has grown', async () => {
    setAnchorContractForTests(fake);
    const first = await anchorNow();
    const tree = await currentTree();
    expect(first).toMatchObject({ index: 0, treeSize: tree.size, rootHash: tree.root, gasUsed: 76176 });
    expect(chain[0].rootHash).toBe(`0x${tree.root}`);
    expect(await anchorNow()).toBeNull();

    await appendLog({ type: 'KEY_RETIRED', institutionId: 'x', keyId: 'anchor-test', retiredAt: new Date().toISOString() });
    const second = await anchorNow();
    expect(second).toMatchObject({ index: 1, treeSize: tree.size + 1 });
    expect(await AnchorRecord.countDocuments()).toBe(2);
    setAnchorContractForTests(null);
  });

  it('lists anchors publicly', async () => {
    const res = await request(app).get('/api/log/anchors');
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0].index).toBe(1);
  });
});
