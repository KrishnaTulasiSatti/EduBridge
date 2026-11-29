import type { Request } from 'express';
import { Router } from 'express';
import { Schema, Types, model, type HydratedDocument, type InferSchemaType } from 'mongoose';
import { z } from 'zod';
import type { KeyPinState, TrustedKeyDTO, TrustedKeyStatus } from '@edubridge/shared';
import { env } from '../../config/env';
import { authenticate, requireRole } from '../../middleware/auth';
import { validateBody } from '../../middleware/validate';
import { AppError } from '../../utils/AppError';
import { StudentDocument } from '../applications/models';
import { AUDIT_ACTIONS, audit } from '../audit/audit.service';
import { User } from '../auth/user.model';

/**
 * Layer 3 of the chain of trust: EduBridge remembers ("pins") every college signing key it has accepted.
 * The first key seen for a college is trusted automatically. After that, a new key or a changed key is
 * held for an EduBridge admin to approve, even when EduVault says it is fine. So a key swapped inside
 * EduVault is noticed here instead of being trusted silently.
 */
const trustedKeySchema = new Schema(
  {
    institutionId: { type: String, required: true, index: true },
    institutionName: { type: String, required: true },
    institutionCode: { type: String, required: true },
    keyId: { type: String, required: true },
    /** Raw Ed25519 public key (base64url) from the key's root certificate. */
    publicKey: { type: String, required: true },
    fingerprint: { type: String, required: true },
    custody: { type: String, enum: ['INSTITUTION', 'EDUVAULT'], required: true },
    status: { type: String, enum: ['TRUSTED', 'PENDING', 'BLOCKED'], required: true },
    reason: { type: String, enum: ['FIRST_KEY', 'NEW_KEY', 'KEY_CHANGED'], required: true },
    certificateValidTo: Date,
    firstSeenAt: { type: Date, required: true, default: Date.now },
    lastSeenAt: { type: Date, required: true, default: Date.now },
    decidedAt: Date,
    decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    note: String,
  },
  { timestamps: false },
);
trustedKeySchema.index({ institutionId: 1, publicKey: 1 }, { unique: true });

export const TrustedKey = model('TrustedKey', trustedKeySchema);
type TrustedKeyDoc = HydratedDocument<InferSchemaType<typeof trustedKeySchema>>;

export function pinState(k: { status: string; reason: string }): KeyPinState {
  if (k.status === 'TRUSTED') return 'TRUSTED';
  if (k.status === 'BLOCKED') return 'BLOCKED';
  return k.reason === 'KEY_CHANGED' ? 'CHANGED' : 'NEW_KEY';
}

export interface PinInput {
  institutionId: string;
  institutionName: string;
  institutionCode: string;
  keyId: string;
  publicKey: string;
  fingerprint: string;
  custody: 'INSTITUTION' | 'EDUVAULT';
  certificateValidTo?: string;
}

/**
 * Looks up the key, saving it on first sight. Call it only for keys whose root certificate checked out,
 * so a forged registry entry is never pinned.
 */
export async function pinKey(k: PinInput, actorId: string, req?: Request): Promise<KeyPinState> {
  const now = new Date();
  const known = await TrustedKey.findOneAndUpdate({ institutionId: k.institutionId, publicKey: k.publicKey }, { $set: { lastSeenAt: now } }, { new: true });
  if (known) return pinState(known);

  const others = await TrustedKey.find({ institutionId: k.institutionId }).select('keyId');
  const reason = others.some((o) => o.keyId === k.keyId) ? 'KEY_CHANGED' : others.length ? 'NEW_KEY' : 'FIRST_KEY';
  const status = reason === 'FIRST_KEY' ? 'TRUSTED' : 'PENDING';
  let saved: TrustedKeyDoc;
  try {
    saved = await TrustedKey.create({
      ...k,
      certificateValidTo: k.certificateValidTo ? new Date(k.certificateValidTo) : undefined,
      status,
      reason,
      firstSeenAt: now,
      lastSeenAt: now,
    });
  } catch (err) {
    // Two imports at the same moment: the other one saved it first.
    if ((err as { code?: number }).code !== 11000) throw err;
    return pinState((await TrustedKey.findOne({ institutionId: k.institutionId, publicKey: k.publicKey }))!);
  }
  await audit({
    actorId,
    actorRole: 'STUDENT',
    action: status === 'TRUSTED' ? AUDIT_ACTIONS.COLLEGE_KEY_SAVED : AUDIT_ACTIONS.COLLEGE_KEY_ALERT,
    resourceType: 'TrustedKey',
    resourceId: saved.id,
    metadata: { institution: k.institutionName, keyId: k.keyId, fingerprint: k.fingerprint, reason },
    req,
  });
  return pinState(saved);
}

/* ------------------------------------------------------------- Admin */

async function toDTO(list: TrustedKeyDoc[]): Promise<TrustedKeyDTO[]> {
  const deciders = await User.find({ _id: { $in: list.map((k) => k.decidedBy).filter(Boolean) } }).select('fullName');
  const names = new Map(deciders.map((u) => [u.id, u.fullName]));
  const counts = await StudentDocument.aggregate<{ _id: { i: string; k: string }; n: number }>([
    { $match: { source: 'EDUVAULT', 'verification.keyId': { $in: list.map((k) => k.keyId) } } },
    { $group: { _id: { i: '$verification.issuer.institutionId', k: '$verification.keyId' }, n: { $sum: 1 } } },
  ]);
  const countOf = (k: TrustedKeyDoc) => counts.find((c) => c._id.i === k.institutionId && c._id.k === k.keyId)?.n ?? 0;
  return list.map((k) => ({
    id: k.id,
    institutionId: k.institutionId,
    institutionName: k.institutionName,
    institutionCode: k.institutionCode,
    keyId: k.keyId,
    fingerprint: k.fingerprint,
    publicKey: k.publicKey,
    custody: k.custody as TrustedKeyDTO['custody'],
    status: k.status as TrustedKeyStatus,
    reason: k.reason as TrustedKeyDTO['reason'],
    state: pinState(k),
    certificateValidTo: k.certificateValidTo?.toISOString(),
    firstSeenAt: k.firstSeenAt.toISOString(),
    lastSeenAt: k.lastSeenAt.toISOString(),
    decidedAt: k.decidedAt?.toISOString(),
    decidedBy: k.decidedBy ? names.get(String(k.decidedBy)) : undefined,
    note: k.note ?? undefined,
    documents: countOf(k),
  }));
}

export const trustedKeysRouter = Router();
trustedKeysRouter.use(authenticate, requireRole('ADMIN'));

trustedKeysRouter.get('/', async (_req, res) => {
  // Keys waiting for a decision first, then by college.
  const list = await TrustedKey.find().sort({ institutionName: 1, firstSeenAt: -1 });
  const order = { PENDING: 0, BLOCKED: 1, TRUSTED: 2 } as Record<string, number>;
  list.sort((a, b) => order[a.status] - order[b.status]);
  res.json({ items: await toDTO(list), rootConfigured: !!env.EDUVAULT_ROOT_PUBLIC_KEY });
});

const decisionSchema = z.object({
  status: z.enum(['TRUSTED', 'BLOCKED']),
  note: z.string().trim().max(300).optional(),
});

/**
 * An admin approves or blocks a college key. Marksheets already imported keep their recorded result;
 * reviewers see the key's current state on the review screen.
 */
trustedKeysRouter.patch('/:id', validateBody(decisionSchema), async (req, res) => {
  const id = String(req.params.id);
  const key = Types.ObjectId.isValid(id) ? await TrustedKey.findById(id) : null;
  if (!key) throw AppError.notFound('Key not found');
  const from = key.status;
  key.status = req.body.status;
  key.note = req.body.note || undefined;
  key.decidedAt = new Date();
  key.decidedBy = new Types.ObjectId(req.user!.id);
  await key.save();
  await audit({
    actorId: req.user!.id,
    actorRole: 'ADMIN',
    action: AUDIT_ACTIONS.COLLEGE_KEY_DECIDED,
    resourceType: 'TrustedKey',
    resourceId: key.id,
    metadata: { institution: key.institutionName, keyId: key.keyId, from, to: key.status, note: key.note },
    req,
  });
  res.json({ key: (await toDTO([key]))[0] });
});

