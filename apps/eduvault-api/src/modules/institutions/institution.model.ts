import { Schema, model, type HydratedDocument, type InferSchemaType } from 'mongoose';
import { INSTITUTION_STATUSES, KEY_CUSTODIES, SIGNING_KEY_STATUSES } from '@eduvault/shared';

const certificateSchema = new Schema(
  {
    /** KeyCertificatePayload, exactly as the root key signed it. */
    payload: { type: Schema.Types.Mixed, required: true },
    signature: { type: String, required: true },
    certifiedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { _id: false },
);

/**
 * A college's public signing key. The private key is created in the college's browser and never sent here.
 * A new key waits for the offline root key to certify it before it can sign.
 */
const signingKeySchema = new Schema(
  {
    keyId: { type: String, required: true },
    algorithm: { type: String, enum: ['Ed25519'], default: 'Ed25519' },
    publicKeyPem: { type: String, required: true },
    /** Raw 32-byte public key, base64url. */
    publicKey: { type: String, required: true },
    fingerprint: { type: String, required: true },
    status: { type: String, enum: SIGNING_KEY_STATUSES, default: 'AWAITING_CERTIFICATE' },
    custody: { type: String, enum: KEY_CUSTODIES, default: 'INSTITUTION' },
    certificate: { type: certificateSchema },
    createdAt: { type: Date, required: true, default: Date.now },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    retiredAt: { type: Date },
    retiredReason: { type: String },
  },
  { _id: false },
);

const institutionSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    university: { type: String, required: true, trim: true },
    code: { type: String, required: true, unique: true, uppercase: true, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    website: { type: String, trim: true },
    status: { type: String, enum: INSTITUTION_STATUSES, default: 'PENDING', index: true },
    contact: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    signingKeys: { type: [signingKeySchema], default: [] },
  },
  { timestamps: true },
);

export type InstitutionDoc = HydratedDocument<InferSchemaType<typeof institutionSchema>>;
export type SigningKeyDoc = InstitutionDoc['signingKeys'][number];
export const Institution = model('Institution', institutionSchema);

/** The certified key the college signs with now. */
export function activeKey(inst: InstitutionDoc) {
  return inst.signingKeys.find((k) => k.status === 'ACTIVE' && !k.retiredAt);
}

/** A new key the college created that the root has not certified yet. */
export function awaitingKey(inst: InstitutionDoc) {
  return inst.signingKeys.find((k) => k.status === 'AWAITING_CERTIFICATE');
}

/** The key to show on summaries: the active one, else the one waiting for a certificate. */
export const currentKey = (inst: InstitutionDoc) => activeKey(inst) ?? awaitingKey(inst);
