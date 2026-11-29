import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { auditLog, consistencyPath, inclusionPath, leafHashOf, merkleRoot, verifyConsistency, verifyInclusion, type LogEntryData, type SubtreeCache } from '@eduvault/shared';

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());
const leaves = (n: number) =>
  Array.from({ length: n }, (_, i) => leafHashOf({ type: 'KEY_RETIRED', institutionId: 'i', keyId: `k${i}`, retiredAt: String(i) }, H));

describe('Merkle tree (RFC 6962)', () => {
  it('matches the RFC definition for small trees', () => {
    const [a, b, c] = leaves(3);
    const node = (l: string, r: string) => crypto.createHash('sha256').update(Buffer.concat([Buffer.from([1]), Buffer.from(l, 'hex'), Buffer.from(r, 'hex')])).digest('hex');
    expect(merkleRoot([], H)).toBe(crypto.createHash('sha256').digest('hex'));
    expect(merkleRoot([a], H)).toBe(a);
    expect(merkleRoot([a, b, c], H)).toBe(node(node(a, b), c));
  });

  it('every leaf has a valid inclusion proof, and a wrong leaf or root fails', () => {
    for (let n = 1; n <= 33; n++) {
      const l = leaves(n);
      const root = merkleRoot(l, H);
      for (let m = 0; m < n; m++) {
        const proof = { leafIndex: m, treeSize: n, path: inclusionPath(m, l, H) };
        expect(verifyInclusion(l[m], proof, root, H)).toBe(true);
        expect(verifyInclusion(l[(m + 1) % n], proof, root, H)).toBe(n === 1);
      }
      expect(verifyInclusion(l[0], { leafIndex: n, treeSize: n, path: [] }, root, H)).toBe(false);
    }
  });

  it('every older tree is consistent with every newer one, and a rewritten history fails', () => {
    const l = leaves(40);
    for (let n = 1; n <= 40; n++) {
      for (let m = 1; m <= n; m++) {
        const path = consistencyPath(m, l.slice(0, n), H);
        expect(verifyConsistency(m, n, merkleRoot(l.slice(0, m), H), merkleRoot(l.slice(0, n), H), path, H)).toBe(true);
      }
    }
    // Change one old entry: the old head no longer fits the new tree.
    const forked = [...l];
    forked[2] = leaves(41)[40];
    const path = consistencyPath(5, forked.slice(0, 9), H);
    expect(verifyConsistency(5, 9, merkleRoot(l.slice(0, 5), H), merkleRoot(forked.slice(0, 9), H), path, H)).toBe(false);
  });

  it('the sub-tree cache gives the same roots and proofs while the log grows', () => {
    const all = leaves(70);
    const cache: SubtreeCache = new Map();
    for (let n = 1; n <= 70; n++) {
      const l = all.slice(0, n);
      expect(merkleRoot(all, H, cache) && merkleRoot(l, H, cache)).toBe(merkleRoot(l, H));
      for (const m of [0, Math.floor(n / 2), n - 1]) {
        expect(inclusionPath(m, all, H, cache, n)).toEqual(inclusionPath(m, l, H));
        if (m > 0) expect(consistencyPath(m, all, H, cache, n)).toEqual(consistencyPath(m, l, H));
      }
    }
    expect(cache.size).toBeGreaterThan(0);
  });
});

describe('college log audit', () => {
  const mine = 'inst-1';
  const entries: LogEntryData[] = [
    { type: 'KEY_CERTIFIED', institutionId: mine, keyId: 'K1', publicKey: 'pkA', custody: 'INSTITUTION', certificateSignature: 's1' },
    { type: 'MARKSHEET_ISSUED', institutionId: mine, keyId: 'K1', documentId: 'D1', documentHash: 'h1' },
    { type: 'KEY_CERTIFIED', institutionId: 'other', keyId: 'X', publicKey: 'pkX', custody: 'INSTITUTION', certificateSignature: 's2' },
    { type: 'KEY_CERTIFIED', institutionId: mine, keyId: 'K2', publicKey: 'pkEvil', custody: 'INSTITUTION', certificateSignature: 's3' },
    { type: 'MARKSHEET_ISSUED', institutionId: mine, keyId: 'K2', documentId: 'D2', documentHash: 'h2' },
    { type: 'MARKSHEET_REVOKED', institutionId: mine, documentId: 'D1', documentHash: 'h1' },
  ];
  const leaves = entries.map((e) => leafHashOf(e, H));
  const head = { treeSize: entries.length, rootHash: merkleRoot(leaves, H) };
  const base = { entries, head, institutionId: mine, knownPublicKeys: ['pkA'], knownDocumentHashes: ['h1'] };

  it('flags keys and marksheets the college did not make, and sees revocations', () => {
    const a = auditLog(base, H);
    expect(a.entriesMatchHead).toBe(true);
    expect(a.anchor).toBe('NONE');
    expect(a.keys.map((k) => [k.keyId, k.known])).toEqual([['K1', true], ['K2', false]]);
    expect(a.issued.map((d) => [d.documentId, d.known, d.revoked])).toEqual([['D1', true, true], ['D2', false, false]]);
    expect([a.unknownKeys, a.unknownDocuments]).toEqual([1, 1]);
  });

  it('compares the log with the blockchain anchor', () => {
    expect(auditLog({ ...base, anchor: { treeSize: 3, rootHash: merkleRoot(leaves.slice(0, 3), H) } }, H).anchor).toBe('MATCH');
    expect(auditLog({ ...base, anchor: { treeSize: 3, rootHash: 'ab'.repeat(32) } }, H).anchor).toBe('MISMATCH');
    expect(auditLog({ ...base, anchor: { treeSize: 9, rootHash: 'ab'.repeat(32) } }, H).anchor).toBe('BEHIND');
  });

  it('notices entries that do not rebuild the signed root', () => {
    const changed = entries.map((e, i) => (i === 4 ? { ...e, documentId: 'D9' } as LogEntryData : e));
    expect(auditLog({ ...base, entries: changed }, H).entriesMatchHead).toBe(false);
  });
});
