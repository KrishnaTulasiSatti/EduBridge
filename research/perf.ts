import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { consistencyPath, inclusionPath, merkleRoot, verifyConsistency, verifyInclusion, type SubtreeCache } from '@eduvault/shared';

/**
 * Experiment 2: how fast the building blocks are, and how proofs grow with the log.
 * Uses the same Merkle code as EduVault and EduBridge (packages/eduvault-shared/src/transparency.ts).
 */

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

function time(fn: () => void, runs: number) {
  fn(); // warm-up
  const samples: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    fn();
    samples.push(performance.now() - t);
  }
  samples.sort((a, b) => a - b);
  return { median: samples[Math.floor(runs / 2)], p95: samples[Math.min(runs - 1, Math.floor(runs * 0.95))] };
}

export interface CryptoRow {
  operation: string;
  medianMs: number;
  p95Ms: number;
}

export function runCrypto(): CryptoRow[] {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const hash = crypto.createHash('sha256').update('marksheet').digest();
  const sig = crypto.sign(null, hash, privateKey);
  const record = JSON.stringify({ documentId: 'EVM-2026-000001', student: { name: 'Rahul Kumar' }, file: { sha256: 'a'.repeat(64) } });
  const pdf = crypto.randomBytes(300 * 1024);
  const rows: [string, () => void, number][] = [
    ['SHA-256 of a 300 KB marksheet PDF', () => crypto.createHash('sha256').update(pdf).digest(), 500],
    ['SHA-256 of the canonical record', () => crypto.createHash('sha256').update(record).digest(), 5000],
    ['Ed25519 sign (college issues)', () => crypto.sign(null, hash, privateKey), 2000],
    ['Ed25519 verify (one signature)', () => crypto.verify(null, hash, publicKey, sig), 2000],
    ['Model A check: certificate + marksheet signature', () => (crypto.verify(null, hash, publicKey, sig), crypto.verify(null, hash, publicKey, sig)), 2000],
  ];
  return rows.map(([operation, fn, runs]) => {
    const t = time(fn, runs);
    return { operation, medianMs: t.median, p95Ms: t.p95 };
  });
}

export interface MerkleRow {
  entries: number;
  rootMs: number;
  inclusionProofMs: number;
  inclusionVerifyMs: number;
  inclusionHashes: number;
  inclusionBytes: number;
  consistencyProofMs: number;
  consistencyVerifyMs: number;
  consistencyHashes: number;
  /** With EduVault's sub-tree cache (already warm, as on a running server). */
  cachedInclusionProofMs: number;
  cachedConsistencyProofMs: number;
  /** New tree head after one more entry is appended. */
  cachedAppendRootMs: number;
}

export function runMerkle(sizes = [100, 1_000, 10_000, 100_000]): MerkleRow[] {
  return sizes.map((n) => {
    const leaves = Array.from({ length: n }, () => crypto.randomBytes(32).toString('hex'));
    const heavy = n >= 10_000;
    const root = merkleRoot(leaves, H);
    const rootT = time(() => merkleRoot(leaves, H), heavy ? 3 : 20);

    const idx = Math.floor(n * 0.37);
    let path: string[] = [];
    const genT = time(() => void (path = inclusionPath(idx, leaves, H)), heavy ? 3 : 20);
    const proof = { leafIndex: idx, treeSize: n, path };
    const verT = time(() => verifyInclusion(leaves[idx], proof, root, H), 2000);
    if (!verifyInclusion(leaves[idx], proof, root, H)) throw new Error('inclusion proof failed');

    const m = Math.floor(n / 2);
    const oldRoot = merkleRoot(leaves.slice(0, m), H);
    let cpath: string[] = [];
    const cgenT = time(() => void (cpath = consistencyPath(m, leaves, H)), heavy ? 3 : 20);
    const cverT = time(() => verifyConsistency(m, n, oldRoot, root, cpath, H), 2000);
    if (!verifyConsistency(m, n, oldRoot, root, cpath, H)) throw new Error('consistency proof failed');

    // EduVault's configuration: the cache is built once and then reused.
    const cache: SubtreeCache = new Map();
    merkleRoot(leaves, H, cache);
    const cIncl = time(() => inclusionPath(idx, leaves, H, cache), 200);
    const cCons = time(() => consistencyPath(m, leaves, H, cache), 200);
    if (inclusionPath(idx, leaves, H, cache).join() !== path.join()) throw new Error('cached proof differs');
    const grown = [...leaves];
    const cAppend = time(() => {
      grown.push(crypto.randomBytes(32).toString('hex'));
      merkleRoot(grown, H, cache);
    }, 200);

    return {
      cachedInclusionProofMs: cIncl.median,
      cachedConsistencyProofMs: cCons.median,
      cachedAppendRootMs: cAppend.median,
      entries: n,
      rootMs: rootT.median,
      inclusionProofMs: genT.median,
      inclusionVerifyMs: verT.median,
      inclusionHashes: path.length,
      inclusionBytes: path.length * 32,
      consistencyProofMs: cgenT.median,
      consistencyVerifyMs: cverT.median,
      consistencyHashes: cpath.length,
    };
  });
}
