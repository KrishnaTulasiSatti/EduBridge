import crypto from 'node:crypto';
import { Schema, model } from 'mongoose';
import { leafHashOf, merkleRoot, type LogEntryData, type SignedTreeHead, type SubtreeCache } from '@eduvault/shared';
import { VaultError, vaultClient } from './vaultClient';

/**
 * EduBridge's own verified copy of EduVault's public log.
 *
 * Inclusion proofs show that a record IS in the log, but nothing can prove that something is NOT
 * there (for example a revocation) without the entries themselves. So EduBridge downloads every
 * entry once, rebuilds each leaf from the entry data, and keeps the new entries only if they rebuild
 * exactly the signed tree head it has already checked for consistency. It can then answer from its
 * own copy: "was this marksheet revoked?" and "was this key retired, and when?" — even when
 * EduVault's registry or share response says otherwise.
 */

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());
const PAGE = 200;

const mirrorSchema = new Schema(
  {
    index: { type: Number, required: true, unique: true },
    leafHash: { type: String, required: true },
    type: { type: String, required: true },
    institutionId: { type: String, required: true },
    keyId: String,
    documentId: String,
    documentHash: { type: String, index: true },
    retiredAt: String,
  },
  { timestamps: false },
);
mirrorSchema.index({ type: 1, institutionId: 1, keyId: 1 });
export const LogMirror = model('LogMirror', mirrorSchema);

let leaves: string[] = [];
let subtrees: SubtreeCache = new Map();

async function loadLeaves() {
  const count = await LogMirror.countDocuments();
  if (leaves.length !== count) {
    const all = await LogMirror.find().sort({ index: 1 }).select('index leafHash');
    leaves = all.map((e) => e.leafHash);
    subtrees = new Map();
  }
  return leaves;
}

export async function resetMirror() {
  await LogMirror.deleteMany({});
  leaves = [];
  subtrees = new Map();
}

export class MirrorUnavailable extends Error {}

/**
 * Brings the copy up to the given (already witnessed) tree head.
 * Returns false when EduVault's entries do not rebuild its own signed root.
 */
export async function syncMirror(sth: SignedTreeHead): Promise<boolean> {
  const have = await loadLeaves();
  const n = sth.head.treeSize;
  if (have.length > n) return false;
  const fresh: { index: number; leafHash: string; data: LogEntryData }[] = [];
  while (have.length + fresh.length < n) {
    const start = have.length + fresh.length;
    let page: { items: { index: number; data: LogEntryData }[] };
    try {
      page = await vaultClient.logEntries(start, Math.min(PAGE, n - start));
    } catch (e) {
      if (e instanceof VaultError && e.status < 500) return false;
      throw new MirrorUnavailable('The log entries could not be fetched');
    }
    if (!page.items.length) return false;
    for (const item of page.items) {
      if (item.index !== have.length + fresh.length) return false;
      // Never trust the server's leaf hash: rebuild it from the data.
      fresh.push({ index: item.index, leafHash: leafHashOf(item.data, H), data: item.data });
      if (have.length + fresh.length === n) break;
    }
  }
  const all = [...have, ...fresh.map((f) => f.leafHash)];
  if (merkleRoot(all, H, subtrees) !== sth.head.rootHash) return false;
  if (fresh.length) {
    await LogMirror.insertMany(
      fresh.map((f) => ({
        index: f.index,
        leafHash: f.leafHash,
        type: f.data.type,
        institutionId: f.data.institutionId,
        keyId: 'keyId' in f.data ? f.data.keyId : undefined,
        documentId: 'documentId' in f.data ? f.data.documentId : undefined,
        documentHash: 'documentHash' in f.data ? f.data.documentHash : undefined,
        retiredAt: f.data.type === 'KEY_RETIRED' ? f.data.retiredAt : undefined,
      })),
      { ordered: false },
    ).catch((e) => {
      // Another import stored the same verified entries at the same moment.
      if ((e as { code?: number }).code !== 11000) throw e;
    });
    leaves = all;
  }
  return true;
}

/** From the verified copy: has this marksheet been revoked? */
export async function revokedInLog(institutionId: string, documentHash: string) {
  return !!(await LogMirror.exists({ type: 'MARKSHEET_REVOKED', institutionId, documentHash }));
}

/** From the verified copy: when was this key retired, if ever? */
export async function retiredInLog(institutionId: string, keyId: string) {
  const e = await LogMirror.findOne({ type: 'KEY_RETIRED', institutionId, keyId }).sort({ index: 1 });
  return e?.retiredAt ?? undefined;
}
