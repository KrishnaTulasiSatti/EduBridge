import crypto from 'node:crypto';
import { Contract, JsonRpcProvider } from 'ethers';
import {
  ANCHOR_ABI,
  leafHashOf,
  verifyConsistency,
  verifyInclusion,
  type ChainAnchor,
  type LogEntryData,
  type SignedTreeHead,
} from '@eduvault/shared';
import type { ChainCheck } from '@edubridge/shared';
import { env } from '../../config/env';
import { VaultError, vaultClient } from './vaultClient';

/**
 * Model C: EduBridge reads EduVault's anchors straight from the blockchain, using its OWN RPC address
 * and contract address. Two checks:
 *
 * 1. The log EduVault shows now must extend the newest anchor on the chain. A rewritten history is
 *    caught even by a partner that never saw the old log.
 * 2. Backdating: a marksheet issued at time T must be in the first anchor made after T + grace.
 *    Anchors carry the block time, which EduVault cannot choose. So a marksheet that claims an old date
 *    (for example signed with a stolen, already retired key) but was added to the log later is caught.
 */

const H = (d: Uint8Array) => new Uint8Array(crypto.createHash('sha256').update(d).digest());

export const chainConfigured = () => !!(env.CHAIN_RPC_URL && env.ANCHOR_CONTRACT) && env.EDUVAULT_CHAIN_CHECK === 'on';

/** Read-only access to the contract. Replaced by a fake in tests. */
export const chainClient = {
  _contract: null as Contract | null,
  contract() {
    this._contract ??= new Contract(env.ANCHOR_CONTRACT, ANCHOR_ABI, new JsonRpcProvider(env.CHAIN_RPC_URL));
    return this._contract;
  },
  async count(): Promise<number> {
    return Number(await this.contract().anchorCount());
  },
  async at(index: number): Promise<ChainAnchor> {
    const a = await this.contract().anchorAt(index);
    return { index, treeSize: Number(a.treeSize), rootHash: String(a.rootHash).replace(/^0x/, ''), timestamp: new Date(Number(a.timestamp) * 1000).toISOString() };
  },
};

export class ChainUnavailable extends Error {}

const chainCall = <T>(p: Promise<T>) =>
  p.catch((e) => {
    throw new ChainUnavailable((e as Error).message);
  });

/** First anchor whose block time is at or after `t`, by binary search (log2(n) chain reads). */
async function firstAnchorAtOrAfter(t: number, count: number) {
  let lo = 0;
  let hi = count - 1;
  let found: ChainAnchor | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const a = await chainCall(chainClient.at(mid));
    if (+new Date(a.timestamp) >= t) {
      found = a;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return found;
}

async function inTree(leaf: string, a: { treeSize: number; rootHash: string }) {
  try {
    const proof = await vaultClient.inclusionProof(leaf, a.treeSize);
    return proof.treeSize === a.treeSize && verifyInclusion(leaf, proof, a.rootHash, H);
  } catch (e) {
    if (e instanceof VaultError && e.status === 404) return false;
    throw new ChainUnavailable('The EduVault log could not be reached');
  }
}

export async function checkChain(sth: SignedTreeHead, documentEntry: LogEntryData, issuedAt: string): Promise<ChainCheck> {
  const count = await chainCall(chainClient.count());
  if (count === 0) return { anchorCount: 0, pending: true };
  const latest = await chainCall(chainClient.at(count - 1));
  const base: ChainCheck = { anchorCount: count, latestTreeSize: latest.treeSize, latestAt: latest.timestamp, pending: false };

  // 1. EduVault's current log must contain the newest anchored log unchanged.
  if (sth.head.treeSize < latest.treeSize) return { ...base, problem: 'BEHIND_CHAIN' };
  let consistent = sth.head.treeSize === latest.treeSize ? sth.head.rootHash === latest.rootHash : false;
  if (sth.head.treeSize > latest.treeSize) {
    const proof = await vaultClient.consistencyProof(latest.treeSize, sth.head.treeSize).catch(() => {
      throw new ChainUnavailable('The EduVault log could not be reached');
    });
    consistent = verifyConsistency(latest.treeSize, sth.head.treeSize, latest.rootHash, sth.head.rootHash, proof.path ?? [], H);
  }
  if (!consistent) return { ...base, problem: 'CHAIN_MISMATCH' };

  // EduVault must keep anchoring. If its log grew but nothing was anchored for longer than the grace
  // period, the new entries may be shown only to some parties (for example hidden from colleges' monitors).
  const graceMs = env.ANCHOR_GRACE_MINUTES * 60 * 1000;
  if (sth.head.treeSize > latest.treeSize && Date.now() - +new Date(latest.timestamp) > graceMs) {
    return { ...base, problem: 'STALE_ANCHOR' };
  }

  // 2. Backdating: the first anchor made after issue time + grace must already contain the marksheet.
  const leaf = leafHashOf(documentEntry, H);
  const due = await firstAnchorAtOrAfter(+new Date(issuedAt) + graceMs, count);
  if (due) {
    if (!(await inTree(leaf, due))) return { ...base, problem: 'BACKDATED', dueAnchorAt: due.timestamp };
    return { ...base, anchoredAt: due.timestamp, anchorIndex: due.index };
  }
  // Recently issued: it may or may not be anchored yet.
  if (await inTree(leaf, latest)) return { ...base, anchoredAt: latest.timestamp, anchorIndex: latest.index };
  return { ...base, pending: true };
}
