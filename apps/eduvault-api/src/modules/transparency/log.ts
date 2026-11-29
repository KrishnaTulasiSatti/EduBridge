import crypto from 'node:crypto';
import { Router } from 'express';
import { Schema, model } from 'mongoose';
import { z } from 'zod';
import {
  canonicalJson,
  consistencyPath,
  inclusionPath,
  leafHashOf,
  merkleRoot,
  type ConsistencyProof,
  type InclusionProof,
  type KeyCertificatePayload,
  type LogEntryData,
  type LogEntryDTO,
  type SignedTreeHead,
  type SubtreeCache,
  type TreeHead,
} from '@eduvault/shared';
import { env } from '../../config/env';
import { AppError } from '../../utils/AppError';
import { Institution } from '../institutions/institution.model';
import { Marksheet } from '../records/models';

/**
 * Model B: an append-only, public Merkle log of trust events (key certificates, key retirements,
 * issued and revoked marksheets). See packages/eduvault-shared/src/transparency.ts.
 */

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

/* -------------------------------------------------------------- Storage */

const logEntrySchema = new Schema(
  {
    index: { type: Number, required: true, unique: true },
    data: { type: Schema.Types.Mixed, required: true },
    leafHash: { type: String, required: true, index: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
// Append-only: entries are never changed or removed.
const immutable = function () {
  throw new Error('Log entries are immutable');
};
logEntrySchema.pre(['updateOne', 'updateMany', 'findOneAndUpdate', 'deleteOne', 'deleteMany', 'findOneAndDelete', 'replaceOne'], immutable);
export const LogEntry = model('LogEntry', logEntrySchema);

/** Holds the log's signing key when LOG_SIGNING_KEY is not set (development convenience). */
const LogSetting = model('LogSetting', new Schema({ _id: String, value: String }));

/* ------------------------------------------------------------ Log key */

const PKCS8_PREFIX = '302e020100300506032b657004220420';
let logKey: { privateKey: crypto.KeyObject; publicKey: string } | null = null;

/**
 * The log key only signs tree heads. It cannot sign marksheets or certify college keys, and a log that
 * signs two different histories is caught by any partner that compares them.
 */
async function getLogKey() {
  if (logKey) return logKey;
  let seed = env.LOG_SIGNING_KEY;
  if (!seed) {
    const saved = await LogSetting.findById('log-signing-key');
    seed = saved?.value ?? crypto.randomBytes(32).toString('base64url');
    if (!saved) await LogSetting.create({ _id: 'log-signing-key', value: seed });
  }
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from(PKCS8_PREFIX, 'hex'), Buffer.from(seed, 'base64url')]), format: 'der', type: 'pkcs8' });
  logKey = { privateKey, publicKey: crypto.createPublicKey(privateKey).export({ format: 'jwk' }).x! };
  return logKey;
}

/* ------------------------------------------------------------- Leaves */

let cache: string[] = [];
/** Hashes of full sub-trees. They never change in an append-only log, so proofs stay fast as it grows. */
let subtrees: SubtreeCache = new Map();
/** Leaf hash → its first position in the log. */
let positions = new Map<string, number>();

/** All leaf hashes in order. Cached: the log only grows, so only new entries are read. */
async function leaves() {
  const fresh = await LogEntry.find({ index: { $gte: cache.length } }).sort({ index: 1 }).select('index leafHash');
  for (const e of fresh) {
    if (e.index !== cache.length) {
      cache = [];
      subtrees = new Map();
      positions = new Map();
      return leaves();
    }
    if (!positions.has(e.leafHash)) positions.set(e.leafHash, cache.length);
    cache.push(e.leafHash);
  }
  return cache;
}

let appendListener: (() => void) | null = null;
/** Lets the anchoring job hear about new entries without an import cycle. */
export const onLogAppend = (fn: () => void) => {
  appendListener = fn;
};

/** Appends one entry. Indexes have no gaps: a clash with a parallel append just retries. */
export async function appendLog(data: LogEntryData) {
  const leafHash = leafHashOf(data, H);
  for (let attempt = 0; attempt < 20; attempt++) {
    const index = await LogEntry.countDocuments();
    try {
      await LogEntry.create({ index, data, leafHash });
      appendListener?.();
      return { index, leafHash };
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  throw new Error('Could not append to the transparency log');
}

/** Same entries, built from stored records. Used to add anything missing (older data, or a failed append). */
function expectedEntries(insts: InstanceType<typeof Institution>[], marksheets: InstanceType<typeof Marksheet>[]) {
  const events: { at: number; data: LogEntryData }[] = [];
  for (const inst of insts) {
    for (const k of inst.signingKeys) {
      if (!k.certificate) continue;
      const p = k.certificate.payload as KeyCertificatePayload;
      events.push({
        at: +new Date(p.certifiedAt),
        data: { type: 'KEY_CERTIFIED', institutionId: inst.id, keyId: k.keyId, publicKey: p.publicKey, custody: k.custody, certificateSignature: k.certificate.signature },
      });
      if (k.retiredAt) {
        // A legacy key is certified after it was retired; its retirement is logged after the certificate.
        events.push({ at: Math.max(+k.retiredAt, +new Date(p.certifiedAt)) + 1, data: { type: 'KEY_RETIRED', institutionId: inst.id, keyId: k.keyId, retiredAt: k.retiredAt.toISOString() } });
      }
    }
  }
  for (const m of marksheets) {
    if (!m.documentId || !m.documentHash || !m.issuedAt) continue;
    const institutionId = String(m.institution);
    events.push({ at: +m.issuedAt, data: { type: 'MARKSHEET_ISSUED', institutionId, keyId: m.keyId!, documentId: m.documentId, documentHash: m.documentHash } });
    if (m.revokedAt) events.push({ at: +m.revokedAt, data: { type: 'MARKSHEET_REVOKED', institutionId, documentId: m.documentId, documentHash: m.documentHash } });
  }
  return events.sort((a, b) => a.at - b.at).map((e) => e.data);
}

/**
 * Adds every event that should be in the log but is not, oldest first. Run at start-up.
 * Safe to run again: entries already present are skipped.
 */
export async function reconcileLog() {
  const [insts, marksheets, present] = await Promise.all([
    Institution.find({ 'signingKeys.certificate': { $exists: true } }),
    Marksheet.find({ status: { $in: ['ISSUED', 'REVOKED'] } }),
    leaves(),
  ]);
  const have = new Set(present);
  let added = 0;
  for (const data of expectedEntries(insts, marksheets)) {
    const leaf = leafHashOf(data, H);
    if (have.has(leaf)) continue;
    await appendLog(data);
    have.add(leaf);
    added++;
  }
  return added;
}

/** Logging must not undo the action it records; anything missed is added by reconcileLog at the next start. */
export async function logEvent(data: LogEntryData) {
  try {
    await appendLog(data);
  } catch (err) {
    console.error('Transparency log append failed; it will be added at the next start-up', err);
  }
}

/* -------------------------------------------------------------- Reads */

/** Size and root of the log right now. */
export async function currentTree() {
  const l = await leaves();
  return { size: l.length, root: merkleRoot(l, H, subtrees) };
}

export async function signedTreeHead(): Promise<SignedTreeHead> {
  const l = await leaves();
  const key = await getLogKey();
  const head: TreeHead = { schema: 'eduvault.tree-head/v1', treeSize: l.length, rootHash: merkleRoot(l, H, subtrees), timestamp: new Date().toISOString() };
  const digest = crypto.createHash('sha256').update(canonicalJson(head)).digest();
  return { head, signature: crypto.sign(null, digest, key.privateKey).toString('base64'), logPublicKey: key.publicKey };
}

export async function inclusionProof(leafHash: string, treeSize?: number): Promise<InclusionProof> {
  const l = await leaves();
  const size = treeSize ?? l.length;
  if (size > l.length || size < 1) throw AppError.badRequest('Unknown tree size');
  const leafIndex = positions.get(leafHash) ?? -1;
  if (leafIndex < 0 || leafIndex >= size) throw new AppError(404, 'NOT_IN_LOG', 'This entry is not in the log');
  return { leafIndex, treeSize: size, path: inclusionPath(leafIndex, l, H, subtrees, size) };
}

export async function consistencyProof(first: number, second: number): Promise<ConsistencyProof> {
  const l = await leaves();
  if (first < 0 || first > second || second > l.length) throw AppError.badRequest('Unknown tree sizes');
  return { first, second, path: consistencyPath(first, l, H, subtrees, second) };
}

export async function entries(start: number, limit: number): Promise<LogEntryDTO[]> {
  const list = await LogEntry.find({ index: { $gte: start } }).sort({ index: 1 }).limit(limit);
  return list.map((e) => ({ index: e.index, data: e.data as LogEntryData, leafHash: e.leafHash, createdAt: (e.get('createdAt') as Date).toISOString() }));
}

/* ------------------------------------------------------------- Routes */

export const logRouter = Router();
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.coerce.number().int().min(0).max(10_000_000);

logRouter.get('/sth', async (_req, res) => {
  res.json(await signedTreeHead());
});

logRouter.get('/proof/inclusion', async (req, res) => {
  const q = z.object({ leafHash: hex64, treeSize: size.optional() }).parse(req.query);
  res.json(await inclusionProof(q.leafHash, q.treeSize));
});

logRouter.get('/proof/consistency', async (req, res) => {
  const q = z.object({ first: size, second: size }).parse(req.query);
  res.json(await consistencyProof(q.first, q.second));
});

logRouter.get('/entries', async (req, res) => {
  const q = z.object({ start: size.default(0), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
  const [items, total] = await Promise.all([entries(q.start, q.limit), LogEntry.countDocuments()]);
  res.json({ items, total });
});

/** For tests: forget the cached leaves and key. */
export const resetLogCache = () => {
  cache = [];
  subtrees = new Map();
  positions = new Map();
  logKey = null;
};
