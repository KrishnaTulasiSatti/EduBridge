import crypto from 'node:crypto';
import type { Request } from 'express';
import { Router } from 'express';
import { Schema, model } from 'mongoose';
import {
  canonicalJson,
  leafHashOf,
  verifyConsistency,
  verifyInclusion,
  type LogEntryData,
  type SignedTreeHead,
} from '@eduvault/shared';
import type { LogWitnessDTO, TransparencyCheck } from '@edubridge/shared';
import { authenticate, requireRole } from '../../middleware/auth';
import { AUDIT_ACTIONS, audit } from '../audit/audit.service';
import { MirrorUnavailable, resetMirror, retiredInLog, revokedInLog, syncMirror } from './mirror';
import { VaultError, vaultClient } from './vaultClient';
import { LOG_NOTES } from './verify';

/**
 * Model B: EduBridge acts as a witness of EduVault's transparency log.
 * It remembers the last signed tree head it accepted. Each new head must:
 *  - be signed by the same log key EduBridge saw first;
 *  - never be smaller than the one before;
 *  - come with a consistency proof that it only adds to the history EduBridge already saw.
 * If any of these fail, EduVault has shown two different histories: an alarm is raised for the admin.
 */

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

const witnessSchema = new Schema(
  {
    _id: { type: String, default: 'eduvault' },
    logPublicKey: String,
    treeSize: Number,
    rootHash: String,
    headTimestamp: String,
    signature: String,
    checkedAt: Date,
    alarm: {
      type: new Schema({ at: Date, reason: String, detail: String, seenTreeSize: Number, seenRootHash: String }, { _id: false }),
    },
  },
  { timestamps: false },
);
export const LogWitness = model('LogWitness', witnessSchema);

export type LogProblem = NonNullable<TransparencyCheck['problem']>;

const PROBLEM_TEXT = LOG_NOTES;

/** Thrown when the log cannot be reached, so the caller can report "service unavailable". */
export class LogUnavailable extends Error {}

const unavailable = (e: unknown) => {
  if (e instanceof VaultError && e.status < 500) return e;
  return new LogUnavailable('The transparency log could not be reached');
};

function headSigned(sth: SignedTreeHead) {
  try {
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: sth.logPublicKey }, format: 'jwk' });
    return crypto.verify(null, crypto.createHash('sha256').update(canonicalJson(sth.head)).digest(), pub, Buffer.from(sth.signature, 'base64'));
  } catch {
    return false;
  }
}

async function raiseAlarm(reason: LogProblem, sth: SignedTreeHead, actorId?: string, req?: Request) {
  const at = new Date();
  await LogWitness.updateOne(
    { _id: 'eduvault' },
    { $set: { alarm: { at, reason, detail: PROBLEM_TEXT[reason], seenTreeSize: sth.head.treeSize, seenRootHash: sth.head.rootHash } } },
    { upsert: true },
  );
  await audit({
    actorId,
    actorRole: actorId ? undefined : 'SYSTEM',
    action: AUDIT_ACTIONS.TRANSPARENCY_ALARM,
    resourceType: 'LogWitness',
    metadata: { reason, treeSize: sth.head.treeSize, rootHash: sth.head.rootHash },
    req,
  });
}

/**
 * Fetches EduVault's latest tree head and checks it against the last one accepted.
 * Returns the head to use for inclusion proofs, or the problem found.
 */
export async function witnessLog(actorId?: string, req?: Request): Promise<{ sth: SignedTreeHead; problem?: LogProblem }> {
  const sth = await vaultClient.getTreeHead().catch((e) => {
    throw unavailable(e);
  });
  const saved = await LogWitness.findById('eduvault');
  // An unresolved alarm stays until an admin has looked at it.
  if (saved?.alarm?.reason) return { sth, problem: saved.alarm.reason as LogProblem };

  let problem: LogProblem | undefined;
  if (sth.head?.schema !== 'eduvault.tree-head/v1' || !headSigned(sth)) problem = 'BAD_SIGNATURE';
  else if (saved?.logPublicKey && saved.logPublicKey !== sth.logPublicKey) problem = 'LOG_KEY_CHANGED';
  else if (saved?.treeSize !== undefined && saved.treeSize !== null) {
    const old = { size: saved.treeSize, root: saved.rootHash! };
    if (sth.head.treeSize < old.size) problem = 'SHRUNK';
    else if (old.size > 0) {
      const proof = await vaultClient.consistencyProof(old.size, sth.head.treeSize).catch((e) => {
        throw unavailable(e);
      });
      if (!verifyConsistency(old.size, sth.head.treeSize, old.root, sth.head.rootHash, proof.path ?? [], H)) problem = 'FORKED';
    }
  }
  if (problem) {
    await raiseAlarm(problem, sth, actorId, req);
    return { sth, problem };
  }

  // Remember the newest head. Never move backwards if two imports run at once.
  await LogWitness.updateOne(
    { _id: 'eduvault', $or: [{ treeSize: { $exists: false } }, { treeSize: null }, { treeSize: { $lte: sth.head.treeSize } }] },
    {
      $set: {
        logPublicKey: sth.logPublicKey,
        treeSize: sth.head.treeSize,
        rootHash: sth.head.rootHash,
        headTimestamp: sth.head.timestamp,
        signature: sth.signature,
        checkedAt: new Date(),
      },
    },
    { upsert: true },
  ).catch((e) => {
    // Lost a race with a newer head: that is fine.
    if ((e as { code?: number }).code !== 11000) throw e;
  });
  return { sth };
}

/** True when the entry is in the tree described by this head. */
export async function provenInLog(data: LogEntryData, sth: SignedTreeHead) {
  const leaf = leafHashOf(data, H);
  if (sth.head.treeSize < 1) return false;
  try {
    const proof = await vaultClient.inclusionProof(leaf, sth.head.treeSize);
    return proof.treeSize === sth.head.treeSize && verifyInclusion(leaf, proof, sth.head.rootHash, H);
  } catch (e) {
    if (e instanceof VaultError && e.status === 404) return false;
    throw unavailable(e);
  }
}

/** Full check for one imported marksheet: the log is consistent, and both its key certificate and its issue are logged. */
export async function checkTransparency(
  keyEntry: LogEntryData,
  documentEntry: LogEntryData,
  actorId: string,
  req?: Request,
): Promise<{ result: TransparencyCheck; sth: SignedTreeHead }> {
  const { sth, problem } = await witnessLog(actorId, req);
  if (problem) return { result: { treeSize: sth.head.treeSize, keyLogged: false, documentLogged: false, problem }, sth };
  const [keyLogged, documentLogged] = await Promise.all([provenInLog(keyEntry, sth), provenInLog(documentEntry, sth)]);
  const result: TransparencyCheck = { treeSize: sth.head.treeSize, keyLogged, documentLogged };
  if (!keyLogged || !documentLogged) {
    result.problem = 'NOT_LOGGED';
    return { result, sth };
  }
  // Absence can only be checked against the entries themselves: keep a verified copy.
  let entriesOk: boolean;
  try {
    entriesOk = await syncMirror(sth);
  } catch (e) {
    if (e instanceof MirrorUnavailable) throw new LogUnavailable(e.message);
    throw e;
  }
  if (!entriesOk) {
    await raiseAlarm('BAD_ENTRIES', sth, actorId, req);
    result.problem = 'BAD_ENTRIES';
    return { result, sth };
  }
  if (documentEntry.type === 'MARKSHEET_ISSUED') {
    const [revoked, retired] = await Promise.all([
      revokedInLog(documentEntry.institutionId, documentEntry.documentHash),
      retiredInLog(documentEntry.institutionId, documentEntry.keyId),
    ]);
    if (revoked) result.revokedInLog = true;
    if (retired) result.keyRetiredInLog = retired;
  }
  return { result, sth };
}

/* ------------------------------------------------------------- Admin */

async function toDTO(): Promise<LogWitnessDTO> {
  const w = await LogWitness.findById('eduvault');
  return {
    logPublicKey: w?.logPublicKey ?? undefined,
    treeSize: w?.treeSize ?? undefined,
    rootHash: w?.rootHash ?? undefined,
    headTimestamp: w?.headTimestamp ?? undefined,
    checkedAt: w?.checkedAt?.toISOString(),
    alarm: w?.alarm?.reason
      ? { at: w.alarm.at!.toISOString(), reason: w.alarm.reason as LogProblem, detail: w.alarm.detail ?? '', seenTreeSize: w.alarm.seenTreeSize ?? undefined }
      : undefined,
  };
}

export const logWitnessRouter = Router();
logWitnessRouter.use(authenticate, requireRole('ADMIN'));

logWitnessRouter.get('/', async (_req, res) => {
  res.json(await toDTO());
});

/** Checks the log now, without waiting for the next import. */
logWitnessRouter.post('/check', async (req, res) => {
  try {
    await witnessLog(req.user!.id, req);
  } catch (e) {
    if (e instanceof LogUnavailable) {
      res.status(503).json({ error: { code: 'EDUVAULT_UNAVAILABLE', message: 'EduVault’s log could not be reached. Try again in a minute.' } });
      return;
    }
    throw e;
  }
  res.json(await toDTO());
});

/**
 * After investigating an alarm, the admin starts witnessing again from EduVault's current head.
 * The alarm itself stays in the audit log.
 */
logWitnessRouter.post('/reset', async (req, res) => {
  const before = await LogWitness.findById('eduvault');
  await LogWitness.deleteOne({ _id: 'eduvault' });
  // The copy is rebuilt from EduVault's current log on the next check.
  await resetMirror();
  await audit({
    actorId: req.user!.id,
    actorRole: 'ADMIN',
    action: AUDIT_ACTIONS.TRANSPARENCY_RESET,
    resourceType: 'LogWitness',
    metadata: { alarm: before?.alarm?.reason, treeSize: before?.treeSize },
    req,
  });
  res.json(await toDTO());
});

