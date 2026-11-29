import { canonicalJson } from './records';

/**
 * Transparency log (Model B), in the style of Certificate Transparency (RFC 6962 / RFC 9162).
 *
 * EduVault appends every trust-relevant event to an append-only Merkle tree and publishes a signed
 * "tree head" (size + root hash). Partners such as EduBridge remember the last head they saw and ask for:
 *  - a consistency proof: the new tree contains the old one unchanged (history was not rewritten);
 *  - an inclusion proof: a given key certificate or marksheet is in the tree.
 * EduVault can still misbehave, but it can no longer do so without leaving evidence.
 *
 * Leaves contain no times and no personal data: only IDs, public keys and hashes that a partner can
 * rebuild from what it already holds.
 */

export type LogEntryData =
  | { type: 'KEY_CERTIFIED'; institutionId: string; keyId: string; publicKey: string; custody: string; certificateSignature: string }
  | { type: 'KEY_RETIRED'; institutionId: string; keyId: string; retiredAt: string }
  | { type: 'MARKSHEET_ISSUED'; institutionId: string; keyId: string; documentId: string; documentHash: string }
  | { type: 'MARKSHEET_REVOKED'; institutionId: string; documentId: string; documentHash: string };

export type LogEntryType = LogEntryData['type'];

export const LOG_ENTRY_LABELS: Record<LogEntryType, string> = {
  KEY_CERTIFIED: 'Key certified',
  KEY_RETIRED: 'Key retired',
  MARKSHEET_ISSUED: 'Marksheet issued',
  MARKSHEET_REVOKED: 'Marksheet revoked',
};

/** The part of a tree head that is signed. */
export interface TreeHead {
  schema: 'eduvault.tree-head/v1';
  treeSize: number;
  /** Hex SHA-256 Merkle root. The empty tree's root is SHA-256 of nothing. */
  rootHash: string;
  timestamp: string;
}

/** A tree head signed by the log key: Ed25519 over SHA-256(canonicalJson(head)). */
export interface SignedTreeHead {
  head: TreeHead;
  signature: string;
  /** Raw Ed25519 public key of the log (base64url). Partners remember it on first use. */
  logPublicKey: string;
}

export interface LogEntryDTO {
  index: number;
  data: LogEntryData;
  leafHash: string;
  createdAt: string;
}

export interface InclusionProof {
  leafIndex: number;
  treeSize: number;
  /** Hex hashes, from the leaf upwards. */
  path: string[];
}

export interface ConsistencyProof {
  first: number;
  second: number;
  path: string[];
}

/* ------------------------------------------------------------- Merkle tree */

/** SHA-256 over bytes. Passed in, so this file works in Node and in the browser. */
export type HashFn = (data: Uint8Array) => Uint8Array;

const hexToBytes = (hex: string) => {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
};
const bytesToHex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** Leaf hash = SHA-256(0x00 || canonical JSON of the entry). The 0x00 / 0x01 prefixes stop a leaf posing as a node. */
export function leafHashOf(data: LogEntryData, hash: HashFn) {
  return bytesToHex(hash(concat(new Uint8Array([0]), new TextEncoder().encode(canonicalJson(data)))));
}

const nodeHash = (hash: HashFn, left: string, right: string) => bytesToHex(hash(concat(new Uint8Array([1]), hexToBytes(left), hexToBytes(right))));

/** Largest power of two strictly smaller than n (n >= 2). */
const splitPoint = (n: number) => {
  let k = 1;
  while (k * 2 < n) k *= 2;
  return k;
};

/**
 * Optional cache of sub-tree hashes. In an append-only log a full, aligned block of 2^k entries never
 * changes, so its hash can be kept forever. With a cache, each proof costs about log2(n) new hashes
 * instead of n. Use one cache per log; never share it between different logs.
 */
export type SubtreeCache = Map<string, string>;

const isPow2 = (x: number) => x > 0 && (x & (x - 1)) === 0;

/** Merkle Tree Hash of leaves[lo, hi). Every left sub-tree in RFC 6962's split is full and aligned, so it can be cached. */
function rangeRoot(leaves: string[], lo: number, hi: number, hash: HashFn, cache?: SubtreeCache): string {
  const n = hi - lo;
  if (n === 1) return leaves[lo];
  const key = cache && isPow2(n) ? `${lo}:${n}` : '';
  if (key) {
    const hit = cache!.get(key);
    if (hit) return hit;
  }
  const k = splitPoint(n);
  const r = nodeHash(hash, rangeRoot(leaves, lo, lo + k, hash, cache), rangeRoot(leaves, lo + k, hi, hash, cache));
  if (key) cache!.set(key, r);
  return r;
}

/** Merkle Tree Hash (RFC 6962 §2.1) over leaf hashes. */
export function merkleRoot(leaves: string[], hash: HashFn, cache?: SubtreeCache): string {
  if (leaves.length === 0) return bytesToHex(hash(new Uint8Array()));
  return rangeRoot(leaves, 0, leaves.length, hash, cache);
}

/** Audit path for leaf m in the tree of the first `size` leaves (default: all) (RFC 6962 §2.1.1). */
export function inclusionPath(m: number, leaves: string[], hash: HashFn, cache?: SubtreeCache, size = leaves.length): string[] {
  const path: string[] = [];
  const walk = (m: number, lo: number, hi: number) => {
    if (hi - lo <= 1) return;
    const k = splitPoint(hi - lo);
    if (m < k) {
      walk(m, lo, lo + k);
      path.push(rangeRoot(leaves, lo + k, hi, hash, cache));
    } else {
      walk(m - k, lo + k, hi);
      path.push(rangeRoot(leaves, lo, lo + k, hash, cache));
    }
  };
  walk(m, 0, size);
  return path;
}

/** Consistency proof between the first m leaves and the first `size` leaves (default: all) (RFC 6962 §2.1.2). */
export function consistencyPath(m: number, leaves: string[], hash: HashFn, cache?: SubtreeCache, size = leaves.length): string[] {
  if (m <= 0 || m >= size) return [];
  const path: string[] = [];
  const sub = (m: number, lo: number, hi: number, whole: boolean) => {
    if (m === hi - lo) {
      if (!whole) path.push(rangeRoot(leaves, lo, hi, hash, cache));
      return;
    }
    const k = splitPoint(hi - lo);
    if (m <= k) {
      sub(m, lo, lo + k, whole);
      path.push(rangeRoot(leaves, lo + k, hi, hash, cache));
    } else {
      sub(m - k, lo + k, hi, false);
      path.push(rangeRoot(leaves, lo, lo + k, hash, cache));
    }
  };
  sub(m, 0, size, true);
  return path;
}

/** Checks an inclusion proof (RFC 9162 §2.1.3.2). */
export function verifyInclusion(leafHash: string, proof: InclusionProof, rootHash: string, hash: HashFn): boolean {
  const { leafIndex, treeSize, path } = proof;
  if (!Number.isInteger(leafIndex) || !Number.isInteger(treeSize) || leafIndex < 0 || leafIndex >= treeSize) return false;
  let fn = leafIndex;
  let sn = treeSize - 1;
  let r = leafHash;
  for (const p of path) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      r = nodeHash(hash, p, r);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn >>= 1;
          sn >>= 1;
        }
      }
    } else {
      r = nodeHash(hash, r, p);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && r === rootHash;
}

/** Checks that the tree of size `second` extends the tree of size `first` (RFC 9162 §2.1.4.2). */
export function verifyConsistency(first: number, second: number, firstHash: string, secondHash: string, path: string[], hash: HashFn): boolean {
  if (!Number.isInteger(first) || !Number.isInteger(second) || first < 0 || first > second) return false;
  if (first === second) return path.length === 0 && firstHash === secondHash;
  if (first === 0) return true; // Every tree extends the empty tree.
  if (path.length === 0) return false;
  const p = isPow2(first) ? [firstHash, ...path] : [...path];
  let fn = first - 1;
  let sn = second - 1;
  while (fn % 2 === 1) {
    fn >>= 1;
    sn >>= 1;
  }
  let fr = p[0];
  let sr = p[0];
  for (const c of p.slice(1)) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = nodeHash(hash, c, fr);
      sr = nodeHash(hash, c, sr);
      if (fn % 2 === 0) {
        while (fn % 2 === 0 && fn !== 0) {
          fn >>= 1;
          sn >>= 1;
        }
      }
    } else {
      sr = nodeHash(hash, sr, c);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return fr === firstHash && sr === secondHash && sn === 0;
}

/* ------------------------------------------------------- Blockchain (Model C) */

/** Human-readable ABI of apps/chain/contracts/EduVaultAnchor.sol (ethers v6 format). */
export const ANCHOR_ABI = [
  'function anchor(uint64 treeSize, bytes32 rootHash)',
  'function anchorCount() view returns (uint256)',
  'function anchorAt(uint256 index) view returns (tuple(uint64 treeSize, uint64 timestamp, bytes32 rootHash))',
  'function latest() view returns (tuple(uint64 treeSize, uint64 timestamp, bytes32 rootHash))',
  'function operator() view returns (address)',
  'event Anchored(uint256 indexed index, uint64 treeSize, bytes32 rootHash, uint64 timestamp)',
] as const;

/** One anchor as read from the chain. `rootHash` is hex without 0x, like the log's root. */
export interface ChainAnchor {
  index: number;
  treeSize: number;
  rootHash: string;
  /** Block time, ISO. Set by the chain, not by EduVault. */
  timestamp: string;
}

export interface AnchorRecordDTO extends ChainAnchor {
  txHash: string;
  blockNumber: number;
  gasUsed?: number;
}

export interface AnchorsResponse {
  chain: { name: string; contract: string; explorerUrl?: string; chainId?: number } | null;
  items: AnchorRecordDTO[];
}

/* ------------------------------------------------------- Issuer log monitor */

/**
 * What a college checks in the public log (pure function, shared by the EduVault website and the
 * experiments). The college compares the log with what only it knows: the public keys of its own key
 * files and the hashes of the marksheets it signed. Anything else under its name is an alert.
 * Leaves are rebuilt from the entry data, so a server cannot show entries that differ from the signed root.
 */
export interface LogAuditInput {
  entries: LogEntryData[];
  head: { treeSize: number; rootHash: string };
  /** Newest blockchain anchor, read directly from the chain (Model C). */
  anchor?: { treeSize: number; rootHash: string };
  institutionId: string;
  knownPublicKeys: string[];
  knownDocumentHashes: string[];
}

export interface LogAudit {
  /** The entries rebuild exactly the signed tree head. */
  entriesMatchHead: boolean;
  /** The log contains the newest blockchain anchor unchanged. NONE = no anchor given. */
  anchor: 'MATCH' | 'MISMATCH' | 'BEHIND' | 'NONE';
  keys: { index: number; keyId: string; publicKey: string; known: boolean; retiredAt?: string }[];
  issued: { index: number; documentId: string; documentHash: string; keyId: string; known: boolean; revoked: boolean }[];
  unknownKeys: number;
  unknownDocuments: number;
}

export function auditLog(input: LogAuditInput, hash: HashFn, cache?: SubtreeCache): LogAudit {
  const leaves = input.entries.map((e) => leafHashOf(e, hash));
  const entriesMatchHead = leaves.length === input.head.treeSize && merkleRoot(leaves, hash, cache) === input.head.rootHash;
  let anchor: LogAudit['anchor'] = 'NONE';
  if (input.anchor) {
    if (leaves.length < input.anchor.treeSize) anchor = 'BEHIND';
    else anchor = merkleRoot(leaves.slice(0, input.anchor.treeSize), hash) === input.anchor.rootHash ? 'MATCH' : 'MISMATCH';
  }
  const knownKeys = new Set(input.knownPublicKeys);
  const knownDocs = new Set(input.knownDocumentHashes);
  const retired = new Map<string, string>();
  const revoked = new Set<string>();
  for (const e of input.entries) {
    if (e.institutionId !== input.institutionId) continue;
    if (e.type === 'KEY_RETIRED') retired.set(e.keyId, e.retiredAt);
    if (e.type === 'MARKSHEET_REVOKED') revoked.add(e.documentHash);
  }
  const keys: LogAudit['keys'] = [];
  const issued: LogAudit['issued'] = [];
  input.entries.forEach((e, index) => {
    if (e.institutionId !== input.institutionId) return;
    if (e.type === 'KEY_CERTIFIED') keys.push({ index, keyId: e.keyId, publicKey: e.publicKey, known: knownKeys.has(e.publicKey), retiredAt: retired.get(e.keyId) });
    if (e.type === 'MARKSHEET_ISSUED') {
      issued.push({ index, documentId: e.documentId, documentHash: e.documentHash, keyId: e.keyId, known: knownDocs.has(e.documentHash), revoked: revoked.has(e.documentHash) });
    }
  });
  return {
    entriesMatchHead,
    anchor,
    keys,
    issued,
    unknownKeys: keys.filter((k) => !k.known).length,
    unknownDocuments: issued.filter((d) => !d.known).length,
  };
}
