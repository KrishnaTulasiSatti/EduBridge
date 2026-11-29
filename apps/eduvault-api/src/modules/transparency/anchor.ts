import { Contract, JsonRpcProvider, Wallet } from 'ethers';
import { Router } from 'express';
import { Schema, model } from 'mongoose';
import { ANCHOR_ABI, type AnchorRecordDTO, type AnchorsResponse } from '@eduvault/shared';
import { env } from '../../config/env';
import { currentTree, onLogAppend } from './log';

/**
 * Model C: every few minutes, if the log has grown, its size and root are written to the
 * EduVaultAnchor contract. Anchors are permanent and carry the block time.
 *
 * The operator wallet can only ADD anchors, and only for a larger log. It cannot change or remove
 * earlier ones, so taking it over does not let anyone rewrite what was already anchored.
 */

const anchorSchema = new Schema(
  {
    index: { type: Number, required: true, unique: true },
    treeSize: { type: Number, required: true },
    rootHash: { type: String, required: true },
    timestamp: { type: Date, required: true },
    txHash: { type: String, required: true },
    blockNumber: { type: Number, required: true },
    gasUsed: Number,
  },
  { timestamps: false },
);
export const AnchorRecord = model('AnchorRecord', anchorSchema);

/** The parts of the contract used here. Replaced by a fake in tests. */
export interface AnchorContract {
  anchorCount(): Promise<bigint>;
  latest(): Promise<{ treeSize: bigint; timestamp: bigint; rootHash: string }>;
  anchor(treeSize: number, rootHash: string): Promise<{ wait(): Promise<{ hash: string; blockNumber: number; gasUsed: bigint; logs: unknown[] } | null> }>;
  /** Reads the Anchored event from a receipt. */
  parseAnchored(receipt: { logs: unknown[] }): { index: number; timestamp: number } | null;
}

let contract: AnchorContract | null = null;

export const chainConfigured = () => !!(env.CHAIN_RPC_URL && env.CHAIN_OPERATOR_KEY && env.ANCHOR_CONTRACT);

function realContract(): AnchorContract {
  const provider = new JsonRpcProvider(env.CHAIN_RPC_URL);
  const wallet = new Wallet(env.CHAIN_OPERATOR_KEY, provider);
  const c = new Contract(env.ANCHOR_CONTRACT, ANCHOR_ABI, wallet);
  return {
    anchorCount: () => c.anchorCount() as Promise<bigint>,
    latest: () => c.latest(),
    anchor: (size, root) => c.anchor(size, root),
    parseAnchored: (receipt) => {
      for (const log of receipt.logs as { topics: string[]; data: string }[]) {
        const parsed = c.interface.parseLog(log);
        if (parsed?.name === 'Anchored') return { index: Number(parsed.args.index), timestamp: Number(parsed.args.timestamp) };
      }
      return null;
    },
  };
}

function getContract() {
  contract ??= realContract();
  return contract;
}

export const setAnchorContractForTests = (c: AnchorContract | null) => {
  contract = c;
};

let running = false;
let lastAnchorAt = 0;

/**
 * Anchors the current log if it is larger than the last anchor on the chain.
 * Returns the new anchor, or null when there was nothing new.
 */
export async function anchorNow(): Promise<AnchorRecordDTO | null> {
  if (running) return null;
  running = true;
  try {
    const c = getContract();
    const tree = await currentTree();
    if (tree.size === 0) return null;
    const count = Number(await c.anchorCount());
    if (count > 0 && Number((await c.latest()).treeSize) >= tree.size) return null;

    const tx = await c.anchor(tree.size, `0x${tree.root}`);
    const receipt = await tx.wait();
    if (!receipt) throw new Error('The anchor transaction was not mined');
    const event = c.parseAnchored(receipt);
    const rec = await AnchorRecord.create({
      index: event?.index ?? count,
      treeSize: tree.size,
      rootHash: tree.root,
      timestamp: new Date((event?.timestamp ?? Math.floor(Date.now() / 1000)) * 1000),
      txHash: receipt.hash,
      blockNumber: receipt.blockNumber,
      gasUsed: Number(receipt.gasUsed),
    });
    lastAnchorAt = Date.now();
    return toDTO(rec);
  } finally {
    running = false;
  }
}

function toDTO(r: InstanceType<typeof AnchorRecord>): AnchorRecordDTO {
  return {
    index: r.index,
    treeSize: r.treeSize,
    rootHash: r.rootHash,
    timestamp: r.timestamp.toISOString(),
    txHash: r.txHash,
    blockNumber: r.blockNumber,
    gasUsed: r.gasUsed ?? undefined,
  };
}

/** Starts the anchoring timer. Errors are logged and retried at the next tick. */
export function startAnchoring() {
  if (!chainConfigured()) return false;
  const tick = () =>
    anchorNow()
      .then((a) => a && console.log(`⛓️  Anchored log size ${a.treeSize} on ${env.CHAIN_NAME} (tx ${a.txHash.slice(0, 12)}…)`))
      .catch((err) => console.error('⛓️  Anchoring failed, will retry:', (err as Error).message));
  void tick();
  const intervalMs = env.ANCHOR_INTERVAL_MINUTES * 60 * 1000;
  setInterval(tick, intervalMs).unref();
  // Also anchor about a minute after the log changes (never more often than the interval), so new
  // entries are anchored before a hosting plan puts the server to sleep.
  let soon: NodeJS.Timeout | null = null;
  onLogAppend(() => {
    if (soon) return;
    const delay = Math.max(60_000, lastAnchorAt + intervalMs - Date.now());
    soon = setTimeout(() => {
      soon = null;
      void tick();
    }, delay);
  });
  return true;
}

/* ------------------------------------------------------------- Routes */

export const anchorsRouter = Router();

/** EduVault's own record of its anchors, for display. Partners read the chain itself. */
anchorsRouter.get('/', async (_req, res) => {
  const items = await AnchorRecord.find().sort({ index: -1 }).limit(100);
  const body: AnchorsResponse = {
    chain: chainConfigured() ? { name: env.CHAIN_NAME, contract: env.ANCHOR_CONTRACT, explorerUrl: env.CHAIN_EXPLORER_URL || undefined } : null,
    items: items.map(toDTO),
  };
  res.json(body);
});
