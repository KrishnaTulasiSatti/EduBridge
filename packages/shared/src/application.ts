import { z } from 'zod';
import type { Decision } from './assessment';
import type { DocumentReviewDTO, EnrolmentCheckDTO } from './verification';

/* ------------------------------------------------------------------ Enums */

export const GENDERS = ['FEMALE', 'MALE', 'OTHER', 'PREFER_NOT_TO_SAY'] as const;
export const GENDER_LABELS: Record<(typeof GENDERS)[number], string> = {
  FEMALE: 'Female',
  MALE: 'Male',
  OTHER: 'Other',
  PREFER_NOT_TO_SAY: 'Prefer not to say',
};

export const EDUCATION_LEVELS = ['DIPLOMA', 'UNDERGRADUATE', 'POSTGRADUATE', 'DOCTORAL'] as const;
export type EducationLevel = (typeof EDUCATION_LEVELS)[number];
export const EDUCATION_LEVEL_LABELS: Record<EducationLevel, string> = {
  DIPLOMA: 'Diploma',
  UNDERGRADUATE: 'Undergraduate',
  POSTGRADUATE: 'Postgraduate',
  DOCTORAL: 'Doctoral',
};

export const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh', 'Goa', 'Gujarat', 'Haryana',
  'Himachal Pradesh', 'Jharkhand', 'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana',
  'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal', 'Andaman and Nicobar Islands', 'Chandigarh',
  'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
] as const;

export const SPECIAL_CIRCUMSTANCES = [
  'SINGLE_PARENT',
  'ORPHAN',
  'FIRST_GENERATION_LEARNER',
  'DISABILITY_IN_FAMILY',
  'MAJOR_MEDICAL_EXPENSES',
  'LOSS_OF_INCOME',
] as const;
export type SpecialCircumstance = (typeof SPECIAL_CIRCUMSTANCES)[number];
export const SPECIAL_CIRCUMSTANCE_LABELS: Record<SpecialCircumstance, string> = {
  SINGLE_PARENT: 'Single-parent family',
  ORPHAN: 'Lost one or both parents',
  FIRST_GENERATION_LEARNER: 'First in family to attend college',
  DISABILITY_IN_FAMILY: 'Disability in the family',
  MAJOR_MEDICAL_EXPENSES: 'Major ongoing medical expenses',
  LOSS_OF_INCOME: 'Recent loss of family income',
};

export const EXPENSE_KEYS = ['tuition', 'hostel', 'books', 'exam', 'transport', 'other'] as const;
export type ExpenseKey = (typeof EXPENSE_KEYS)[number];
export const EXPENSE_LABELS: Record<ExpenseKey, string> = {
  tuition: 'Tuition fee',
  hostel: 'Hostel & accommodation',
  books: 'Books & materials',
  exam: 'Examination fee',
  transport: 'Transport',
  other: 'Other education costs',
};

export const APPLICATION_STATUSES = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_VERIFICATION',
  'VOLUNTEER_REVIEWED',
  'ASSESSED',
  'APPROVED',
  'ON_HOLD',
  'REJECTED',
  'PARTIALLY_FUNDED',
  'FULLY_FUNDED',
] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];
export const APPLICATION_STATUS_LABELS: Record<ApplicationStatus, string> = {
  DRAFT: 'Draft',
  SUBMITTED: 'Submitted',
  UNDER_VERIFICATION: 'Under verification',
  VOLUNTEER_REVIEWED: 'Volunteer reviewed',
  ASSESSED: 'Assessed',
  APPROVED: 'Approved',
  ON_HOLD: 'On hold',
  REJECTED: 'Not approved',
  PARTIALLY_FUNDED: 'Partly supported',
  FULLY_FUNDED: 'Fully supported',
};

export const DOCUMENT_TYPES = ['MARKSHEET', 'INCOME_CERTIFICATE', 'COLLEGE_ID', 'FEE_RECEIPT'] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];
export const DOCUMENT_TYPE_LABELS: Record<DocumentType, string> = {
  MARKSHEET: 'Latest academic marksheet',
  INCOME_CERTIFICATE: 'Income certificate',
  COLLEGE_ID: 'College ID card',
  FEE_RECEIPT: 'College fee receipt',
};

/** Applications submitted before this date did not have to include a fee receipt. */
export const FEE_RECEIPT_REQUIRED_FROM = new Date('2026-11-25T00:00:00+05:30');

/** Documents an application must include, given when it was submitted (undefined = not yet submitted). */
export function requiredDocumentTypes(submittedAt?: string | Date | null): DocumentType[] {
  if (submittedAt && new Date(submittedAt) < FEE_RECEIPT_REQUIRED_FROM) return DOCUMENT_TYPES.filter((t) => t !== 'FEE_RECEIPT');
  return [...DOCUMENT_TYPES];
}

/** The amount on the fee receipt must equal the tuition fee entered under "Support needed". */
export function feeReceiptProblem(receiptAmount: number | undefined, tuition: number | undefined): string | undefined {
  if (receiptAmount === undefined || !Number.isFinite(receiptAmount) || receiptAmount <= 0) return 'Enter the amount shown on the receipt';
  if (tuition === undefined || tuition === null || tuition <= 0) return 'Enter your tuition fee under “Support needed” first';
  if (receiptAmount !== tuition) {
    const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;
    return `The receipt amount (${inr(receiptAmount)}) does not match the tuition fee you entered (${inr(tuition)})`;
  }
  return undefined;
}

export const DOCUMENT_STATUSES = [
  'PENDING',
  'PROCESSING',
  'VERIFIED',
  'REVIEW_REQUIRED',
  'REJECTED',
  'SERVICE_UNAVAILABLE',
] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export const DOCUMENT_STATUS_LABELS: Record<DocumentStatus, string> = {
  PENDING: 'Awaiting verification',
  PROCESSING: 'Verification in progress',
  VERIFIED: 'Verified',
  REVIEW_REQUIRED: 'Needs review',
  REJECTED: 'Rejected',
  SERVICE_UNAVAILABLE: 'Service unavailable',
};

export const ALLOWED_UPLOAD_TYPES = ['application/pdf', 'image/jpeg', 'image/png'] as const;
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/* ---------------------------------------------------------------- Helpers */

const MAX_AMOUNT = 1_00_00_000; // ₹1 crore — sanity bound
const money = (label: string) =>
  z
    .number({ error: `Enter the ${label}` })
    .int('Use whole rupees')
    .min(0, 'Cannot be negative')
    .max(MAX_AMOUNT, 'This amount looks too large');

const text = (min: number, max: number, msg: string) => z.string().trim().min(min, msg).max(max, `At most ${max} characters`);

function ageOn(dob: Date, on = new Date()) {
  let age = on.getFullYear() - dob.getFullYear();
  const m = on.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && on.getDate() < dob.getDate())) age--;
  return age;
}

/* -------------------------------------------------------- Profile sections */

export const personalBase = z.object({
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Enter your date of birth'),
  gender: z.enum(GENDERS, { error: 'Select an option' }),
  addressLine: text(5, 200, 'Enter your address'),
  city: text(2, 80, 'Enter your city or town'),
  district: text(2, 80, 'Enter your district'),
  state: z.enum(INDIAN_STATES, { error: 'Select your state' }),
  pincode: z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit PIN code'),
});
export const personalSchema = personalBase.superRefine((v, ctx) => {
  const dob = new Date(v.dateOfBirth);
  const age = Number.isNaN(dob.getTime()) ? -1 : ageOn(dob);
  if (age < 14 || age > 45) ctx.addIssue({ code: 'custom', path: ['dateOfBirth'], message: 'Age must be between 14 and 45' });
});
export type PersonalDetails = z.infer<typeof personalBase>;

export const educationBase = z.object({
  institutionName: text(3, 150, 'Enter your college or institution'),
  university: text(3, 150, 'Enter your university or board'),
  level: z.enum(EDUCATION_LEVELS, { error: 'Select your level of study' }),
  course: text(2, 80, 'Enter your course, e.g. B.Tech'),
  specialization: z.string().trim().max(80).optional().or(z.literal('')),
  currentYear: z.number({ error: 'Select your current year' }).int().min(1).max(6),
  durationYears: z.number({ error: 'Select course duration' }).int().min(1).max(6),
  rollNumber: text(3, 30, 'Enter your roll or registration number'),
  lastExamPercentage: z.number({ error: 'Enter your last exam percentage' }).min(0).max(100, 'Must be 100 or less'),
});
export const educationSchema = educationBase.superRefine((v, ctx) => {
  if (v.currentYear > v.durationYears)
    ctx.addIssue({ code: 'custom', path: ['currentYear'], message: 'Current year cannot exceed course duration' });
});
export type EducationDetails = z.infer<typeof educationBase>;

/* ---------------------------------------------------- Application sections */

export const familyBase = z.object({
  familyMembers: z.number({ error: 'Enter the number of family members' }).int().min(1, 'At least 1').max(20),
  earningMembers: z.number({ error: 'Enter the number of earning members' }).int().min(0).max(20),
  dependentsStudying: z.number({ error: 'Enter how many are studying' }).int().min(1, 'Include yourself').max(20),
  annualFamilyIncome: money('annual family income'),
  primaryEarnerOccupation: text(2, 80, 'Enter the occupation'),
  circumstances: z.array(z.enum(SPECIAL_CIRCUMSTANCES)).max(SPECIAL_CIRCUMSTANCES.length),
  circumstancesNote: z.string().trim().max(1000, 'At most 1000 characters').optional().or(z.literal('')),
});
export const familySchema = familyBase.superRefine((v, ctx) => {
  if (v.earningMembers > v.familyMembers)
    ctx.addIssue({ code: 'custom', path: ['earningMembers'], message: 'Cannot exceed family members' });
  if (v.dependentsStudying > v.familyMembers)
    ctx.addIssue({ code: 'custom', path: ['dependentsStudying'], message: 'Cannot exceed family members' });
});
export type FamilyDetails = z.infer<typeof familyBase>;

export const supportBase = z.object({
  expenses: z.object({
    tuition: money('tuition fee'),
    hostel: money('hostel cost'),
    books: money('books cost'),
    exam: money('exam fee'),
    transport: money('transport cost'),
    other: money('other costs'),
  }),
  existingAid: money('existing aid amount'),
  existingAidSource: z.string().trim().max(150).optional().or(z.literal('')),
  requestedAmount: money('amount requested').min(1000, 'Request at least ₹1,000'),
  statement: text(1, 2000, 'Tell us why you need this support'),
});
export const totalExpenses = (e: Partial<Record<ExpenseKey, number>> | undefined) =>
  EXPENSE_KEYS.reduce((sum, k) => sum + (Number.isFinite(e?.[k]) ? (e![k] as number) : 0), 0);

export const supportSchema = supportBase.superRefine((v, ctx) => {
  const total = totalExpenses(v.expenses);
  if (total <= 0) ctx.addIssue({ code: 'custom', path: ['expenses', 'tuition'], message: 'Enter at least one expense' });
  if (v.existingAid > 0 && !v.existingAidSource)
    ctx.addIssue({ code: 'custom', path: ['existingAidSource'], message: 'Tell us where this aid comes from' });
  const gap = total - v.existingAid;
  if (v.requestedAmount > gap)
    ctx.addIssue({
      code: 'custom',
      path: ['requestedAmount'],
      message: `Cannot exceed your remaining need of ₹${Math.max(gap, 0).toLocaleString('en-IN')}`,
    });
});
export type SupportRequest = z.infer<typeof supportBase>;

export const documentMetaSchema = z.object({
  type: z.enum(DOCUMENT_TYPES),
  certificateNumber: z.string().trim().max(40).optional(),
  rollNumber: z.string().trim().max(30).optional(),
  /** Income certificate only: used by reviewers to find the certificate on the AP Seva portal. */
  aadhaarNumber: z.string().trim().max(20).optional(),
  /** Fee receipt only: the amount printed on the receipt, in whole rupees. */
  receiptAmount: z.coerce.number().int('Use whole rupees').min(1).max(MAX_AMOUNT).optional(),
});

export const submitSchema = z.object({
  declaration: z.literal(true, { error: 'Please confirm the declaration' }),
  consentToVerify: z.literal(true, { error: 'Verification consent is required' }),
});

/* --------------------------------------------------------------- DTO types */

export interface StudentProfileDTO {
  personal: Partial<PersonalDetails>;
  education: Partial<EducationDetails>;
  updatedAt?: string;
}

export type DocumentSource = 'UPLOAD' | 'EDUVAULT';

/** A comparison between what the student entered and what the verified document says. */
/**
 * EduBridge remembers each college's signing keys ("pinning").
 * TRUSTED: first key seen for the college, or approved by an admin.
 * NEW_KEY: the college started using another key; an admin must approve it.
 * CHANGED: a different public key appeared under a key ID EduBridge already knows. A warning sign.
 * BLOCKED: an admin refused this key.
 */
export const KEY_PIN_STATES = ['TRUSTED', 'NEW_KEY', 'CHANGED', 'BLOCKED'] as const;
export type KeyPinState = (typeof KEY_PIN_STATES)[number];
export const KEY_PIN_LABELS: Record<KeyPinState, string> = {
  TRUSTED: 'Trusted',
  NEW_KEY: 'New key, needs approval',
  CHANGED: 'Key changed, needs checking',
  BLOCKED: 'Blocked',
};

/** Result of checking EduVault's transparency log for one imported marksheet. */
export interface TransparencyCheck {
  /** Size of the log tree the proofs were checked against. */
  treeSize: number;
  keyLogged: boolean;
  documentLogged: boolean;
  /** From EduBridge's verified copy of the log: the marksheet has a revocation entry. */
  revokedInLog?: boolean;
  /** From EduBridge's verified copy of the log: when the signing key was retired, if it was. */
  keyRetiredInLog?: string;
  /** Set when something is wrong: the log changed its history or key, an entry is missing, or its entries do not match its root. */
  problem?: 'BAD_SIGNATURE' | 'LOG_KEY_CHANGED' | 'SHRUNK' | 'FORKED' | 'NOT_LOGGED' | 'BAD_ENTRIES';
}

/** Result of checking EduVault's blockchain anchors for one imported marksheet. */
export interface ChainCheck {
  anchorCount: number;
  latestTreeSize?: number;
  latestAt?: string;
  /** Block time of the anchor that contains this marksheet: it existed by then. */
  anchoredAt?: string;
  anchorIndex?: number;
  /** Issued recently, not in an anchor yet. Not a problem. */
  pending: boolean;
  /** When an anchor should already contain a backdated marksheet. */
  dueAnchorAt?: string;
  problem?: 'CHAIN_MISMATCH' | 'BEHIND_CHAIN' | 'BACKDATED' | 'STALE_ANCHOR';
}

/** EduBridge's record of the last EduVault log state it accepted. */
export interface LogWitnessDTO {
  logPublicKey?: string;
  treeSize?: number;
  rootHash?: string;
  headTimestamp?: string;
  checkedAt?: string;
  alarm?: { at: string; reason: NonNullable<TransparencyCheck['problem']>; detail: string; seenTreeSize?: number };
}

export const TRUSTED_KEY_STATUSES = ['TRUSTED', 'PENDING', 'BLOCKED'] as const;
export type TrustedKeyStatus = (typeof TRUSTED_KEY_STATUSES)[number];

export interface TrustedKeyDTO {
  id: string;
  institutionId: string;
  institutionName: string;
  institutionCode: string;
  keyId: string;
  fingerprint: string;
  publicKey: string;
  custody: 'INSTITUTION' | 'EDUVAULT';
  status: TrustedKeyStatus;
  /** Why it was saved: the first key for the college, a new key, or a changed key. */
  reason: 'FIRST_KEY' | 'NEW_KEY' | 'KEY_CHANGED';
  state: KeyPinState;
  certificateValidTo?: string;
  firstSeenAt: string;
  lastSeenAt: string;
  decidedAt?: string;
  decidedBy?: string;
  note?: string;
  /** Imported marksheets signed with this key. */
  documents: number;
}

export interface VerificationCheck {
  field: string;
  application?: string;
  document: string;
  match: boolean;
}

/** Result of checking an EduVault marksheet's digital signature and contents. */
export interface DocumentVerificationDTO {
  method: 'EDUVAULT_SIGNATURE';
  verifiedAt: string;
  consentReference: string;
  documentId: string;
  documentStatus: 'ISSUED' | 'REVOKED' | string;
  issuer: { institutionId: string; name: string; university: string; code: string; registryStatus?: string };
  keyId: string;
  keyFingerprint?: string;
  documentHash: string;
  hashMatches: boolean;
  /** The received PDF is byte-for-byte the file that was signed. */
  fileHashMatches: boolean;
  signatureValid: boolean;
  issuerTrusted: boolean;
  /**
   * The signing key carries a certificate from EduVault's offline root key, checked with EduBridge's own
   * copy of the root public key, and the marksheet was signed while that certificate was valid.
   * Missing on marksheets imported before certificates were added.
   */
  keyCertified?: boolean;
  /** Who held the private key: the college itself, or (older keys) EduVault on the college's behalf. */
  keyCustody?: 'INSTITUTION' | 'EDUVAULT';
  /** EduBridge's own record of this college key (see TrustedKeyDTO). */
  keyPin?: KeyPinState;
  /** Plain explanation when the key check did not pass. */
  keyNote?: string;
  /** Model B: what EduBridge found in EduVault's public transparency log. Missing when the check is switched off. */
  transparency?: TransparencyCheck;
  /** Model C: what EduBridge found on the blockchain. Missing when the chain check is off. */
  chain?: ChainCheck;
  checks: VerificationCheck[];
  summary: string;
  marksheet: {
    studentName: string;
    rollNumber: string;
    programme: string;
    semester: number;
    academicYear: string;
    examSession: string;
    result: string;
    percentage?: number;
    fileSha256: string;
    fileSize: number;
    issuedAt: string;
    testData: boolean;
  };
}

export interface DocumentDTO {
  id: string;
  type: DocumentType;
  status: DocumentStatus;
  source: DocumentSource;
  originalName: string;
  mimeType: string;
  size: number;
  sha256: string;
  certificateNumber?: string;
  rollNumber?: string;
  /** Last 4 digits only. The full number is stored encrypted and shown only to the assigned reviewer. */
  aadhaarLast4?: string;
  /** Fee receipt: the amount the student entered from the receipt. */
  receiptAmount?: number;
  uploadedAt: string;
  verification?: DocumentVerificationDTO;
  /** Latest manual check by a volunteer or administrator. */
  review?: DocumentReviewDTO;
  /** College ID: automatic enrolment check against the college's EduVault records. */
  enrolmentCheck?: EnrolmentCheckDTO;
}

export interface StatusEvent {
  status: ApplicationStatus;
  at: string;
  note?: string;
}

export interface ApplicationDTO {
  id: string;
  applicationNumber: string;
  academicYear: string;
  status: ApplicationStatus;
  family: Partial<FamilyDetails>;
  support: Partial<SupportRequest> & { expenses?: Partial<SupportRequest['expenses']> };
  documents: DocumentDTO[];
  history: StatusEvent[];
  submittedAt?: string;
  createdAt: string;
  updatedAt: string;
  /** The administrator's decision as the student sees it (no internal reasons or scores). */
  outcome?: { decision: Decision; approvedAmount?: number; message?: string; decidedAt: string };
  /** Profile captured at submission time (present once submitted). */
  profileSnapshot?: StudentProfileDTO;
}

export interface ApplicationSummaryDTO {
  id: string;
  applicationNumber: string;
  academicYear: string;
  status: ApplicationStatus;
  studentName: string;
  institutionName?: string;
  course?: string;
  level?: EducationLevel;
  state?: string;
  requestedAmount?: number;
  documentsUploaded: number;
  submittedAt?: string;
}

/** Academic year runs June → May, e.g. "2026-27". */
export function currentAcademicYear(d = new Date()) {
  const y = d.getMonth() >= 5 ? d.getFullYear() : d.getFullYear() - 1;
  return `${y}-${String((y + 1) % 100).padStart(2, '0')}`;
}
