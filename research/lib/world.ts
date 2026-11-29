import crypto from 'node:crypto';
import {
  canonicalJson,
  consistencyPath,
  inclusionPath,
  leafHashOf,
  merkleRoot,
  type ChainAnchor,
  type IssuerRegistryEntry,
  type KeyCertificate,
  type KeyCertificatePayload,
  type LogEntryData,
  type MarksheetPayload,
  type RedeemResponse,
  type RegistryKey,
  type SignedTreeHead,
} from '@eduvault/shared';

/**
 * A simulated EduVault for the experiments: colleges with keys, the root key, the registry,
 * the transparency log and the blockchain anchors. Everything is signed and hashed for real, in
 * the same formats as the running system. Attack scenarios change this world the way an attacker could.
 */

export const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());
export const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
export const raw = (k: crypto.KeyObject) => crypto.createPublicKey(k).export({ format: 'jwk' }).x!;
export const newKey = () => crypto.generateKeyPairSync('ed25519').privateKey;
const pem = (k: crypto.KeyObject) => crypto.createPublicKey(k).export({ type: 'spki', format: 'pem' }).toString();

export const HOUR = 3600 * 1000;
export const DAY = 24 * HOUR;
const YEAR = 365 * DAY;

export interface CollegeKey {
  keyId: string;
  priv: crypto.KeyObject;
  /** The certified public key. Normally the key's own; attacks may differ. */
  certifiedFor?: crypto.KeyObject;
  certifiedBy?: crypto.KeyObject;
  certified: boolean;
  validFrom: number;
  validTo: number;
  retiredAt?: number;
  /** Registry shows this public key instead of the real one (a swap inside EduVault). */
  registryShows?: crypto.KeyObject;
}

export interface College {
  id: string;
  name: string;
  university: string;
  code: string;
  status: 'ACTIVE' | 'SUSPENDED';
  keys: CollegeKey[];
}

let docCounter = 0;
const PDF = Buffer.from('%PDF-1.4\n% research marksheet\n%%EOF');

export class World {
  root = newKey();
  logKey = newKey();
  colleges: College[] = [];
  /** Log entries; leaves are derived from them, as in EduVault. */
  entries: LogEntryData[] = [];
  /** What only the college knows: public keys of its own key files and hashes of marksheets it signed. */
  genuineKeys = new Set<string>();
  genuineDocs = new Set<string>();
  get leaves() {
    return this.entries.map((e) => leafHashOf(e, H));
  }
  anchors: ChainAnchor[] = [];
  /** Network requests EduBridge would make (registry, log, chain), counted by the experiment. */
  calls = 0;

  addCollege(name: string, certified = true): College {
    const id = crypto.randomBytes(12).toString('hex');
    const code = name.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 6);
    const c: College = { id, name, university: 'Coastal Technological University (Test)', code, status: 'ACTIVE', keys: [] };
    this.colleges.push(c);
    this.addKey(c, { certified });
    return c;
  }

  /** A college key, certified by the root (or by `certifiedBy`), and logged like EduVault does. */
  addKey(c: College, o: Partial<CollegeKey> & { at?: number; log?: boolean; forged?: boolean } = {}): CollegeKey {
    const at = o.at ?? Date.now() - YEAR / 2;
    const k: CollegeKey = {
      keyId: o.keyId ?? `${c.code}-${c.keys.length + 1}`,
      priv: o.priv ?? newKey(),
      certified: o.certified ?? true,
      certifiedBy: o.certifiedBy,
      certifiedFor: o.certifiedFor,
      validFrom: o.validFrom ?? at,
      validTo: o.validTo ?? at + 2 * YEAR,
      retiredAt: o.retiredAt,
      registryShows: o.registryShows,
    };
    c.keys.push(k);
    if (!o.forged && !o.certifiedFor) this.genuineKeys.add(raw(k.priv));
    if (k.certified && o.log !== false) this.log(this.keyEntry(c, k));
    if (k.retiredAt && o.log !== false) this.log({ type: 'KEY_RETIRED', institutionId: c.id, keyId: k.keyId, retiredAt: new Date(k.retiredAt).toISOString() });
    return k;
  }

  certificate(c: College, k: CollegeKey): KeyCertificate {
    const payload: KeyCertificatePayload = {
      schema: 'eduvault.key-certificate/v1',
      rootKeyId: 'ROOT-RESEARCH',
      institution: { institutionId: c.id, code: c.code, name: c.name, university: c.university },
      keyId: k.keyId,
      algorithm: 'Ed25519',
      publicKey: raw(k.certifiedFor ?? k.priv),
      custody: 'INSTITUTION',
      validFrom: new Date(k.validFrom).toISOString(),
      validTo: new Date(k.validTo).toISOString(),
      certifiedAt: new Date(k.validFrom).toISOString(),
    };
    return { payload, signature: crypto.sign(null, Buffer.from(sha(canonicalJson(payload)), 'hex'), k.certifiedBy ?? this.root).toString('base64') };
  }

  keyEntry(c: College, k: CollegeKey): LogEntryData {
    const cert = this.certificate(c, k);
    return { type: 'KEY_CERTIFIED', institutionId: c.id, keyId: k.keyId, publicKey: cert.payload.publicKey, custody: 'INSTITUTION', certificateSignature: cert.signature };
  }

  registry(c: College): IssuerRegistryEntry {
    const keys: RegistryKey[] = c.keys.map((k) => ({
      keyId: k.keyId,
      algorithm: 'Ed25519',
      publicKeyPem: pem(k.registryShows ?? k.priv),
      publicKey: raw(k.registryShows ?? k.priv),
      fingerprint: '',
      createdAt: new Date(k.validFrom).toISOString(),
      status: k.retiredAt ? 'RETIRED' : 'ACTIVE',
      custody: 'INSTITUTION',
      retiredAt: k.retiredAt ? new Date(k.retiredAt).toISOString() : undefined,
      certificate: k.certified ? this.certificate(c, k) : undefined,
    }));
    return { institutionId: c.id, name: c.name, university: c.university, code: c.code, status: c.status, keys };
  }

  log(data: LogEntryData) {
    const leaf = leafHashOf(data, H);
    if (!this.leaves.includes(leaf)) this.entries.push(data);
  }

  /** Issues a marksheet signed with `signer` (default: the key's own private key). */
  issue(
    c: College,
    k: CollegeKey,
    o: { issuedAt?: number; signer?: crypto.KeyObject; log?: boolean; status?: 'ISSUED' | 'REVOKED'; revokeLogged?: boolean; forged?: boolean } = {},
  ): RedeemResponse {
    const payload: MarksheetPayload = {
      schema: 'eduvault.marksheet/v2',
      documentId: `EVM-2026-${String(++docCounter).padStart(6, '0')}`,
      issuer: { institutionId: c.id, name: c.name, university: c.university, code: c.code },
      student: { name: 'Rahul Kumar', rollNumber: '21KV1A0542' },
      programme: 'B.Tech Computer Science and Engineering',
      semester: 5,
      academicYear: '2025-26',
      examSession: 'November 2025',
      result: 'PASS',
      percentage: 78,
      file: { sha256: sha(PDF), size: PDF.length, mimeType: 'application/pdf' },
      issuedAt: new Date(o.issuedAt ?? Date.now() - 2 * HOUR).toISOString(),
      testData: true,
    };
    const documentHash = sha(canonicalJson(payload));
    if (!o.forged && !o.signer) this.genuineDocs.add(documentHash);
    if (o.log !== false) this.log(this.docEntry(payload, k.keyId, documentHash));
    if (o.revokeLogged) this.log({ type: 'MARKSHEET_REVOKED', institutionId: c.id, documentId: payload.documentId, documentHash });
    return {
      consentReference: 'CNS-2026-RESEARCH',
      sharedAt: new Date().toISOString(),
      document: {
        type: 'MARKSHEET',
        status: o.status ?? 'ISSUED',
        payload,
        signature: {
          algorithm: 'Ed25519',
          hashAlgorithm: 'SHA-256',
          documentHash,
          signature: crypto.sign(null, Buffer.from(documentHash, 'hex'), o.signer ?? k.priv).toString('base64'),
          keyId: k.keyId,
          keyFingerprint: '',
        },
        fileBase64: PDF.toString('base64'),
      },
    };
  }

  docEntry(p: MarksheetPayload, keyId: string, documentHash: string): LogEntryData {
    return { type: 'MARKSHEET_ISSUED', institutionId: p.issuer.institutionId, keyId, documentId: p.documentId, documentHash };
  }

  /** Anchors the current log on the "chain" with a block time `ago` ms in the past. */
  anchor(ago = 0, size = this.leaves.length) {
    this.anchors.push({ index: this.anchors.length, treeSize: size, rootHash: merkleRoot(this.leaves.slice(0, size), H), timestamp: new Date(Date.now() - ago).toISOString() });
  }

  sth(): SignedTreeHead {
    const head = { schema: 'eduvault.tree-head/v1' as const, treeSize: this.leaves.length, rootHash: merkleRoot(this.leaves, H), timestamp: new Date().toISOString() };
    return { head, signature: crypto.sign(null, Buffer.from(sha(canonicalJson(head)), 'hex'), this.logKey).toString('base64'), logPublicKey: raw(this.logKey) };
  }

  inclusion(leaf: string, size: number) {
    const leafIndex = this.leaves.slice(0, size).indexOf(leaf);
    return leafIndex < 0 ? null : { leafIndex, treeSize: size, path: inclusionPath(leafIndex, this.leaves.slice(0, size), H) };
  }

  consistency(first: number, second: number) {
    return { first, second, path: consistencyPath(first, this.leaves.slice(0, second), H) };
  }
}
