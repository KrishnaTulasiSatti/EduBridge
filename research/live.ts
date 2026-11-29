import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Contract, JsonRpcProvider } from 'ethers';
import {
  ANCHOR_ABI,
  canonicalJson,
  leafHashOf,
  merkleRoot,
  verifyConsistency,
  verifyInclusion,
  type ConsistencyProof,
  type InclusionProof,
  type LogEntryDTO,
  type SignedTreeHead,
} from '@eduvault/shared';

/**
 * Experiment 4: the real, deployed system over the public internet. READ-ONLY: nothing is written to
 * the chain or to EduVault.
 *  - every anchor on the Sepolia contract, with its real gas and fee;
 *  - latency of each network request a design makes (EduVault on Render, Sepolia public RPC);
 *  - an end-to-end check of a live marksheet entry, per design, with every proof verified.
 *
 * Settings (all optional): LIVE_EDUVAULT_URL, LIVE_RPC_URL, LIVE_ANCHOR_CONTRACT.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

export interface LiveResult {
  available: boolean;
  reason?: string;
  network: { name: string; chainId: number; rpc: string; contract: string; eduvault: string };
  deployment?: { gasUsed: number; txHash: string; block: number };
  anchors: { index: number; treeSize: number; timestamp: string; txHash?: string; gasUsed?: number; feeEth?: number; block?: number }[];
  requests: { request: string; medianMs: number; p95Ms: number; n: number }[];
  endToEnd: { model: string; requests: number; medianMs: number; p95Ms: number; n: number; proofsValid: boolean }[];
  log: { treeSize: number; entries: number };
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { medianMs: s[Math.floor(s.length / 2)], p95Ms: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))], n: s.length };
};

async function timed<T>(fn: () => Promise<T>) {
  const t = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t };
}

export async function runLive(repeats = 20): Promise<LiveResult> {
  const dep = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps/chain/deployments/sepolia.json'), 'utf8'));
  const eduvault = (process.env.LIVE_EDUVAULT_URL ?? 'https://eduvault-api-h0h9.onrender.com').replace(/\/$/, '');
  const rpc = process.env.LIVE_RPC_URL ?? 'https://ethereum-sepolia-rpc.publicnode.com';
  const contractAddress = process.env.LIVE_ANCHOR_CONTRACT ?? dep.address;
  const result: LiveResult = {
    available: false,
    network: { name: 'Ethereum Sepolia', chainId: dep.chainId, rpc, contract: contractAddress, eduvault },
    anchors: [],
    requests: [],
    endToEnd: [],
    log: { treeSize: 0, entries: 0 },
  };

  const get = async <T>(p: string): Promise<T> => {
    const res = await fetch(`${eduvault}${p}`, { signal: AbortSignal.timeout(120_000) });
    if (!res.ok) throw new Error(`${p} → HTTP ${res.status}`);
    return (await res.json()) as T;
  };

  try {
    // Render's free plan sleeps: wake it first so cold starts do not count.
    await get('/api/health');
    const provider = new JsonRpcProvider(rpc, undefined, { staticNetwork: true });
    const contract = new Contract(contractAddress, ANCHOR_ABI, provider);

    /* -------------------------------------------- Anchors and their real gas */
    const depReceipt = await provider.getTransactionReceipt(dep.txHash);
    if (depReceipt) result.deployment = { gasUsed: Number(depReceipt.gasUsed), txHash: dep.txHash, block: depReceipt.blockNumber };
    const events = await contract.queryFilter(contract.filters.Anchored(), dep.block);
    for (const ev of events) {
      const args = (ev as unknown as { args: { index: bigint; treeSize: bigint; timestamp: bigint } }).args;
      const receipt = await provider.getTransactionReceipt(ev.transactionHash);
      result.anchors.push({
        index: Number(args.index),
        treeSize: Number(args.treeSize),
        timestamp: new Date(Number(args.timestamp) * 1000).toISOString(),
        txHash: ev.transactionHash,
        gasUsed: receipt ? Number(receipt.gasUsed) : undefined,
        feeEth: receipt ? Number(receipt.gasUsed * receipt.gasPrice) / 1e18 : undefined,
        block: receipt?.blockNumber,
      });
    }

    /* -------------------------------------------- Live log content */
    const sth0 = await get<SignedTreeHead>('/api/log/sth');
    const entries = (await get<{ items: LogEntryDTO[] }>(`/api/log/entries?start=0&limit=200`)).items;
    result.log = { treeSize: sth0.head.treeSize, entries: entries.length };
    const doc = [...entries].reverse().find((e) => e.data.type === 'MARKSHEET_ISSUED');
    const key = doc && entries.find((e) => e.data.type === 'KEY_CERTIFIED' && 'keyId' in e.data && e.data.keyId === (doc.data as { keyId: string }).keyId);
    if (!doc || !key) throw new Error('The live log has no issued marksheet with its key certificate yet');
    const institutionId = doc.data.institutionId;

    /* -------------------------------------------- Each request, timed */
    const count = Number(await contract.anchorCount());
    const firstAnchorSize = count ? Number((await contract.anchorAt(0)).treeSize) : 0;
    const req: Record<string, () => Promise<unknown>> = {
      'EduVault: registry entry (GET /api/registry/issuers/:id)': () => get(`/api/registry/issuers/${institutionId}`),
      'EduVault: signed tree head (GET /api/log/sth)': () => get('/api/log/sth'),
      'EduVault: inclusion proof': () => get(`/api/log/proof/inclusion?leafHash=${doc.leafHash}&treeSize=${sth0.head.treeSize}`),
      'EduVault: consistency proof': () => get(`/api/log/proof/consistency?first=${Math.max(1, firstAnchorSize)}&second=${sth0.head.treeSize}`),
      'Sepolia RPC: anchorCount()': () => contract.anchorCount(),
      'Sepolia RPC: anchorAt(i)': () => contract.anchorAt(0),
    };
    for (const [name, fn] of Object.entries(req)) {
      const samples: number[] = [];
      for (let i = 0; i < repeats; i++) samples.push((await timed(fn)).ms);
      result.requests.push({ request: name, ...stats(samples) });
    }

    /* -------------------------------------------- End-to-end, per design */
    const docLeaf = leafHashOf(doc.data, H);
    const keyLeaf = leafHashOf(key.data, H);
    const headSigned = (s: SignedTreeHead) => {
      const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: s.logPublicKey }, format: 'jwk' });
      return crypto.verify(null, crypto.createHash('sha256').update(canonicalJson(s.head)).digest(), pub, Buffer.from(s.signature, 'base64'));
    };

    const runA = async () => {
      await get(`/api/registry/issuers/${institutionId}`);
      return { requests: 1, ok: true };
    };
    // Same order as EduBridge's witness: tree head, then consistency, then both inclusion proofs in parallel.
    const runB = async (prev: SignedTreeHead) => {
      await get(`/api/registry/issuers/${institutionId}`);
      const sth = await get<SignedTreeHead>('/api/log/sth');
      const n = sth.head.treeSize;
      let requests = 2;
      let consOk = prev.head.treeSize === n ? prev.head.rootHash === sth.head.rootHash : true;
      if (prev.head.treeSize > 0 && prev.head.treeSize < n) {
        const cons = await get<ConsistencyProof>(`/api/log/proof/consistency?first=${prev.head.treeSize}&second=${n}`);
        requests++;
        consOk = verifyConsistency(prev.head.treeSize, n, prev.head.rootHash, sth.head.rootHash, cons.path ?? [], H);
      }
      const [incD, incK] = await Promise.all([
        get<InclusionProof>(`/api/log/proof/inclusion?leafHash=${docLeaf}&treeSize=${n}`),
        get<InclusionProof>(`/api/log/proof/inclusion?leafHash=${keyLeaf}&treeSize=${n}`),
      ]);
      requests += 2;
      // EduBridge's verified copy: fetch the entries and rebuild the signed root (new entries only;
      // measured here as a full download, the worst case for a small log).
      const page = await get<{ items: LogEntryDTO[] }>(`/api/log/entries?start=0&limit=200`);
      requests++;
      const mirrorOk = page.items.length === n && merkleRoot(page.items.map((e) => leafHashOf(e.data, H)), H) === sth.head.rootHash;
      const ok = headSigned(sth) && consOk && mirrorOk && verifyInclusion(docLeaf, incD, sth.head.rootHash, H) && verifyInclusion(keyLeaf, incK, sth.head.rootHash, H);
      return { requests, ok, sth };
    };
    const runC = async (prev: SignedTreeHead) => {
      const b = await runB(prev);
      const c = Number(await contract.anchorCount());
      if (c === 0) return { requests: b.requests + 1, ok: b.ok };
      // Binary search for the first anchor after the marksheet's time (as EduBridge does).
      let lo = 0;
      let hi = c - 1;
      let reads = 0;
      let due: { treeSize: bigint; rootHash: string } | null = null;
      const target = Date.parse(doc.createdAt) / 1000 + 30 * 60;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const a = await contract.anchorAt(mid);
        reads++;
        if (Number(a.timestamp) >= target) {
          due = a;
          hi = mid - 1;
        } else lo = mid + 1;
      }
      const latest = await contract.anchorAt(c - 1);
      const lSize = Number(latest.treeSize);
      const lRoot = String(latest.rootHash).replace(/^0x/, '');
      const n = b.sth.head.treeSize;
      const cons = lSize < n ? await get<ConsistencyProof>(`/api/log/proof/consistency?first=${lSize}&second=${n}`) : ({ path: [] } as unknown as ConsistencyProof);
      const anchorOk = lSize === n ? lRoot === b.sth.head.rootHash : verifyConsistency(lSize, n, lRoot, b.sth.head.rootHash, cons.path ?? [], H);
      let incOk = true;
      if (due) {
        const inc = await get<InclusionProof>(`/api/log/proof/inclusion?leafHash=${docLeaf}&treeSize=${Number(due.treeSize)}`);
        incOk = verifyInclusion(docLeaf, inc, String(due.rootHash).replace(/^0x/, ''), H);
      }
      const requests = b.requests + 1 + reads + 1 + (lSize < n ? 1 : 0) + (due ? 1 : 0);
      return { requests, ok: b.ok && anchorOk && incOk };
    };

    const designs: [string, () => Promise<{ requests: number; ok: boolean }>][] = [
      ['A', runA],
      ['B', () => runB(sth0)],
      ['C', () => runC(sth0)],
    ];
    for (const [model, fn] of designs) {
      const samples: number[] = [];
      let requests = 0;
      let valid = true;
      for (let i = 0; i < repeats; i++) {
        const r = await timed(fn);
        samples.push(r.ms);
        requests = r.value.requests;
        valid &&= r.value.ok;
      }
      result.endToEnd.push({ model, requests, proofsValid: valid, ...stats(samples) });
    }
    result.available = true;
  } catch (e) {
    result.reason = (e as Error).message;
  }
  return result;
}
