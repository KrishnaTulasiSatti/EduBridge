import { auditLog, leafHashOf, type IssuerRegistryEntry, type RedeemResponse } from '@eduvault/shared';
import { H, raw, type World } from './world';

/**
 * The four designs compared in the paper, built from EduBridge's REAL verification code:
 *  0  Central registry   the original design: signature checked with whatever key EduVault's registry returns
 *  A  Signatures + PKI   college-held keys, root certificates, key pinning (Layers 1–3)
 *  B  + transparency log A plus the witnessed Merkle log
 *  C  + blockchain       B plus blockchain anchors (fork and backdating checks)
 */
export const MODELS = ['0', 'A', 'B', 'C'] as const;
export type Model = (typeof MODELS)[number];
export const MODEL_NAMES: Record<Model, string> = {
  '0': 'Central registry (original)',
  A: 'Model A: signatures + root PKI + pinning',
  B: 'Model B: A + transparency log',
  C: 'Model C: B + blockchain anchors',
};

// EduBridge modules are loaded after the environment is set (see security.ts).
type Mods = {
  verify: typeof import('../../apps/edubridge-api/src/modules/eduvault/verify');
  trusted: typeof import('../../apps/edubridge-api/src/modules/eduvault/trustedKeys');
  witness: typeof import('../../apps/edubridge-api/src/modules/eduvault/witness');
  chain: typeof import('../../apps/edubridge-api/src/modules/eduvault/chain');
  vault: typeof import('../../apps/edubridge-api/src/modules/eduvault/vaultClient');
  mirror: typeof import('../../apps/edubridge-api/src/modules/eduvault/mirror');
};
let m: Mods;
export const useModules = (mods: Mods) => {
  m = mods;
};

const ACTOR = '000000000000000000000001';

/** Points EduBridge's EduVault and chain clients at this simulated world. */
export function connect(world: World) {
  const { vaultClient, VaultError } = m.vault;
  vaultClient.getTreeHead = async () => (world.calls++, world.sth());
  vaultClient.inclusionProof = async (leaf: string, size: number) => {
    world.calls++;
    const p = world.inclusion(leaf, size);
    if (!p) throw new VaultError(404, 'NOT_IN_LOG', 'not in log');
    return p;
  };
  vaultClient.consistencyProof = async (a: number, b: number) => (world.calls++, world.consistency(a, b));
  vaultClient.logEntries = async (start: number, limit: number) => {
    world.calls++;
    const items = world.entries.slice(start, start + limit).map((data, i) => ({ index: start + i, data, leafHash: leafHashOf(data, H), createdAt: '' }));
    return { items, total: world.entries.length };
  };
  m.chain.chainClient.count = async () => (world.calls++, world.anchors.length);
  m.chain.chainClient.at = async (i: number) => (world.calls++, world.anchors[i]);
}

/** EduBridge forgets everything it learned (pinned keys, last log head). */
export async function forget() {
  await m.trusted.TrustedKey.deleteMany({});
  await m.witness.LogWitness.deleteMany({});
  await m.mirror.resetMirror();
}

/**
 * The college's log monitor (the same shared auditLog code the EduVault website runs).
 * Model B: without anchors a compromised EduVault can show the college a log without the forgery
 * (a split view), so the monitor cannot be relied on. Model C: the college reads the newest anchor from
 * the chain; any log it is shown must contain that anchor, so the forgery is either visible to it or
 * the log does not match the chain. Either way the college is alerted.
 */
export function collegeMonitorAlerts(model: Model, world: World, institutionId: string) {
  if (model !== 'C') return false;
  const latest = world.anchors.at(-1);
  const head = world.sth().head;
  const audit = auditLog(
    {
      entries: world.entries,
      head,
      anchor: latest ? { treeSize: latest.treeSize, rootHash: latest.rootHash } : undefined,
      institutionId,
      knownPublicKeys: [...world.genuineKeys],
      knownDocumentHashes: [...world.genuineDocs],
    },
    H,
  );
  return audit.unknownKeys + audit.unknownDocuments > 0 || !audit.entriesMatchHead || (audit.anchor !== 'MATCH' && audit.anchor !== 'NONE');
}

export type Status = 'VERIFIED' | 'REVIEW_REQUIRED' | 'REJECTED' | 'SERVICE_UNAVAILABLE';

export interface Verdict {
  status: Status;
  note?: string;
}

/** Verifies one shared marksheet the way the given design would. */
export async function verifyAs(model: Model, world: World, shared: RedeemResponse, issuer: IssuerRegistryEntry | null): Promise<Verdict> {
  const { checkSignature, checkKeyCertificate, assessMarksheet } = m.verify;
  const doc = shared.document;
  const applicant = {
    fullName: doc.payload.student.name,
    rollNumber: doc.payload.student.rollNumber,
    institutionName: doc.payload.issuer.name,
    university: doc.payload.issuer.university,
  };

  if (model === '0') {
    // Original design: trust the registry's key, nothing else.
    const sig = checkSignature(doc, issuer);
    if (!sig.hashMatches || !sig.signatureValid || !sig.fileHashMatches) return { status: 'REJECTED', note: 'signature' };
    if (doc.status === 'REVOKED') return { status: 'REJECTED', note: 'revoked' };
    if (!issuer || issuer.status !== 'ACTIVE') return { status: 'REVIEW_REQUIRED', note: 'issuer' };
    return { status: 'VERIFIED' };
  }

  const certificate = checkKeyCertificate(doc, issuer, raw(world.root));
  const trust: Parameters<typeof assessMarksheet>[3] = { certificate };
  if (issuer && certificate.certifiedPublicKey && certificate.problem !== 'BAD_CERTIFICATE') {
    trust.pin = await m.trusted.pinKey(
      {
        institutionId: issuer.institutionId,
        institutionName: issuer.name,
        institutionCode: issuer.code,
        keyId: doc.signature.keyId,
        publicKey: certificate.certifiedPublicKey,
        fingerprint: m.verify.fingerprintOfRaw(certificate.certifiedPublicKey),
        custody: 'INSTITUTION',
        certificateValidTo: certificate.validTo,
      },
      ACTOR,
    );
  }
  if ((model === 'B' || model === 'C') && issuer && certificate.certified && certificate.key?.certificate && certificate.certifiedPublicKey) {
    const docEntry = { type: 'MARKSHEET_ISSUED' as const, institutionId: doc.payload.issuer.institutionId, keyId: doc.signature.keyId, documentId: doc.payload.documentId, documentHash: doc.signature.documentHash };
    const keyEntry = {
      type: 'KEY_CERTIFIED' as const,
      institutionId: issuer.institutionId,
      keyId: doc.signature.keyId,
      publicKey: certificate.certifiedPublicKey,
      custody: certificate.key.custody,
      certificateSignature: certificate.key.certificate.signature,
    };
    const { result, sth } = await m.witness.checkTransparency(keyEntry, docEntry, ACTOR);
    trust.transparency = result;
    if (model === 'C' && !result.problem) trust.chain = await m.chain.checkChain(sth, docEntry, doc.payload.issuedAt);
  }
  const out = assessMarksheet(shared, issuer, applicant, trust);
  const v = out.verification;
  const sigOk = v.signatureValid && v.hashMatches && v.fileHashMatches;
  return { status: out.status as Status, note: !sigOk ? 'signature or file does not match' : (v.keyNote ?? v.transparency?.problem ?? v.chain?.problem) };
}

/** True when the forged marksheet (or the hidden revocation) is recorded in the public log. */
export function inPublicLog(world: World, shared: RedeemResponse, revocation = false) {
  const p = shared.document.payload;
  const data = revocation
    ? { type: 'MARKSHEET_REVOKED' as const, institutionId: p.issuer.institutionId, documentId: p.documentId, documentHash: shared.document.signature.documentHash }
    : { type: 'MARKSHEET_ISSUED' as const, institutionId: p.issuer.institutionId, keyId: shared.document.signature.keyId, documentId: p.documentId, documentHash: shared.document.signature.documentHash };
  return world.leaves.includes(leafHashOf(data, H));
}
