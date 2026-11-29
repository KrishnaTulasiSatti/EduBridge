/**
 * Runs every experiment and writes the results to research/results/.
 *
 *   npm run research            all experiments
 *   npm run research -- quick   fewer repeats and smaller logs (for a fast check)
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MODELS, MODEL_NAMES, type Model } from './lib/models';
import { runLive } from './live';
import { liveSection } from './liveReport';
import { runCrypto, runMerkle } from './perf';
import { runSecurity, type Outcome, type SecurityRow } from './security';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT = path.join(ROOT, 'research/results');
const quick = process.argv.includes('quick');
/** `offline` skips the live public-network experiment. */
const offline = process.argv.includes('offline');

const csv = (rows: Record<string, unknown>[]) => {
  const cols = Object.keys(rows[0]);
  const cell = (v: unknown) => {
    const s = typeof v === 'number' ? String(Math.round(v * 1000) / 1000) : String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
};
const md = (head: string[], rows: (string | number)[][]) =>
  [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map((r) => `| ${r.join(' | ')} |`)].join('\n');
const f = (n: number, d = 3) => (n >= 100 ? n.toFixed(0) : n >= 1 ? n.toFixed(Math.min(d, 2)) : n.toFixed(d));
const int = (n: number) => Math.round(n).toLocaleString('en-US');

const SHORT: Record<Outcome, string> = {
  Accepted: '✅ Accepted',
  'False alarm': '⚠️ Review (false alarm)',
  Blocked: '🛑 Blocked',
  Flagged: '🚩 Flagged for review',
  'Detected by college monitor': '🔔 Detected by college monitor',
  'Accepted, publicly logged': '📜 Accepted, but publicly logged',
  Undetected: '❌ Undetected',
  Error: 'Error',
};

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const started = new Date();
  console.log('1/4  Security matrix (real EduBridge verification code)…');
  const sec = await runSecurity(quick ? 5 : 50);

  console.log('2/4  Speed: crypto and Merkle proofs…');
  const cryptoRows = runCrypto();
  const merkleRows = runMerkle(quick ? [100, 1_000, 10_000] : [100, 1_000, 10_000, 100_000]);

  console.log('3/4  Gas on the EVM (Hardhat)…');
  const gasFile = path.join(OUT, 'gas.json');
  execFileSync(process.execPath, [path.join(ROOT, 'node_modules/hardhat/internal/cli/bootstrap.js'), 'run', 'scripts/bench-gas.js'], {
    cwd: path.join(ROOT, 'apps/chain'),
    env: { ...process.env, GAS_OUT: gasFile },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const gas = JSON.parse(fs.readFileSync(gasFile, 'utf8'));

  console.log(offline ? '4/4  Live network: skipped (offline)' : '4/4  Live network: Sepolia + deployed EduVault (read-only)…');
  const live = offline ? null : await runLive(quick ? 5 : 20);
  if (live) fs.writeFileSync(path.join(OUT, 'live.json'), JSON.stringify(live, null, 2));
  if (live && !live.available) console.log(`     live experiment not available: ${live.reason}`);

  /* ------------------------------------------------------ Cost model */
  const batches = [1, 10, 100, 1000];
  const naiveBatchPerDoc = (b: number) => (b === 1 ? gas.naivePerDocument : b <= 10 ? gas.naiveBatch[10].perDocument : b <= 100 ? gas.naiveBatch[100].perDocument : gas.naiveBatch[500].perDocument);
  const costRows = batches.map((b) => ({
    marksheetsPerBatch: b,
    gasPerMarksheet_naiveOneTxEach: gas.naivePerDocument,
    gasPerMarksheet_naiveBatched: naiveBatchPerDoc(b),
    gasPerMarksheet_anchor: gas.anchorSteady / b,
    anchorSavingVsNaiveBatched: 1 - gas.anchorSteady / b / naiveBatchPerDoc(b),
  }));
  const gwei = [1, 30, 100];
  const per1000 = (gasPerDoc: number, g: number) => (gasPerDoc * 1000 * g) / 1e9;

  /* ------------------------------------------------------ Files */
  fs.writeFileSync(path.join(OUT, 'security.csv'), csv(sec.rows as unknown as Record<string, unknown>[]));
  fs.writeFileSync(path.join(OUT, 'verification-timing.csv'), csv(sec.timing));
  fs.writeFileSync(path.join(OUT, 'crypto.csv'), csv(cryptoRows as unknown as Record<string, unknown>[]));
  fs.writeFileSync(path.join(OUT, 'merkle.csv'), csv(merkleRows as unknown as Record<string, unknown>[]));
  fs.writeFileSync(path.join(OUT, 'cost.csv'), csv(costRows));
  const env = {
    date: started.toISOString(),
    cpu: os.cpus()[0]?.model,
    cores: os.cpus().length,
    memoryGB: Math.round(os.totalmem() / 1e9),
    os: `${os.type()} ${os.release()}`,
    node: process.version,
    mode: quick ? 'quick' : 'full',
  };
  fs.writeFileSync(path.join(OUT, 'environment.json'), JSON.stringify(env, null, 2));

  /* ------------------------------------------------------ Report */
  const scenarios = [...new Map(sec.rows.map((r) => [r.id, r])).values()];
  const cellOf = (id: string, model: Model) => SHORT[sec.rows.find((r) => r.id === id && r.model === model)!.outcome];
  const count = (model: Model, kinds: Outcome[], kind: 'honest' | 'attack') =>
    sec.rows.filter((r) => r.model === model && r.kind === kind && kinds.includes(r.outcome)).length;
  const attacks = scenarios.filter((s) => s.kind === 'attack').length;

  const report = `# EduBridge trust experiments

Generated by \`npm run research\` on ${env.date.slice(0, 10)}. Machine: ${env.cpu} (${env.cores} cores, ${env.memoryGB} GB), ${env.os}, Node ${env.node}.
Raw data: the CSV and JSON files in this folder.

## Designs compared

| Design | What it adds |
| --- | --- |
| **0** | ${MODEL_NAMES['0']}: the marksheet signature is checked with whatever key EduVault's registry returns. |
| **A** | ${MODEL_NAMES.A}: colleges hold their own keys; an offline root key certifies them; EduBridge pins known keys. |
| **B** | ${MODEL_NAMES.B}: an append-only Merkle log of keys and marksheets, witnessed by EduBridge. |
| **C** | ${MODEL_NAMES.C}: the log root is anchored on a blockchain every few minutes. |

## 1. Security: who stops what

Each scenario was run against each design with a fresh simulated EduVault (real Ed25519 signatures, real Merkle proofs)
and EduBridge's real verification code (\`apps/edubridge-api/src/modules/eduvault\`).

${md(
  ['#', 'Scenario', 'Attacker', ...MODELS.map((m) => `Design ${m}`)],
  scenarios.map((s) => [s.id, s.title, s.attacker, ...MODELS.map((m) => cellOf(s.id, m))]),
)}

**Legend.** 🛑 Blocked = rejected automatically. 🚩 Flagged = sent to a human reviewer. 🔔 Detected by college monitor = accepted
at import, but the affected college's log monitor raises an alert (it reads the anchors from the chain, so it cannot be shown a
different log). 📜 Accepted, but publicly logged = not stopped, but the forgery is in the public log, so audits can find it later.
❌ Undetected = accepted with no trace.

### Summary

${md(
  ['Design', `Stopped at import (blocked or flagged) of ${attacks}`, 'Detected by college monitor', 'Accepted but publicly logged', 'Undetected', 'Honest cases accepted', 'Honest cases sent to review'],
  MODELS.map((m) => [
    `**${m}**`,
    count(m, ['Blocked', 'Flagged'], 'attack'),
    count(m, ['Detected by college monitor'], 'attack'),
    count(m, ['Accepted, publicly logged'], 'attack'),
    count(m, ['Undetected'], 'attack'),
    count(m, ['Accepted'], 'honest'),
    count(m, ['False alarm'], 'honest'),
  ]),
)}

Notes:
- The honest "key rotation" case (H4) is sent to review by A, B and C on purpose: key pinning asks an admin to approve every new
  college key. This is the price of catching T8.
- T9 and T10 need an attacker who controls EduVault *and* holds a valid college or root key. No design rejects them at import.
  B leaves public evidence; with C the college's monitor is alerted, because the log it is shown must contain the anchored history.
- T13 (a revoked marksheet served as valid) is rejected by B and C: EduBridge keeps its own verified copy of the log and finds the revocation.
- The college monitor raised no alerts in any honest case.

## 2. Verification time and network requests

Honest marksheet (H1), ${quick ? 5 : 50} runs per design. Time is EduBridge's own work, including its database look-ups, with a
zero-latency simulated network, so real latency adds roughly one round trip per request.

${md(
  ['Design', 'Median (ms)', '95th percentile (ms)', 'Network requests'],
  sec.timing.map((t) => [`**${t.model}**`, f(t.medianMs), f(t.p95Ms), t.calls]),
)}

### Cryptographic operations

${md(['Operation', 'Median (ms)', '95th percentile (ms)'], cryptoRows.map((r) => [r.operation, f(r.medianMs, 4), f(r.p95Ms, 4)]))}

### Transparency log growth

Proof size grows with log₂(entries). Two ways of making proofs are measured: **without a cache** (every proof rebuilds the
tree, O(n)) and **with EduVault's sub-tree cache** (full blocks of 2ᵏ entries never change in an append-only log, so their
hashes are kept; each proof then needs about log₂(n) new hashes). Verifying is the same either way.

${md(
  ['Log entries', 'Root (ms)', 'Inclusion proof without cache: make (ms)', 'verify (ms)', 'size (hashes / bytes)', 'Consistency proof without cache: make (ms)', 'verify (ms)', 'size (hashes)'],
  merkleRows.map((r) => [
    int(r.entries),
    f(r.rootMs),
    f(r.inclusionProofMs),
    f(r.inclusionVerifyMs, 4),
    `${r.inclusionHashes} / ${r.inclusionBytes}`,
    f(r.consistencyProofMs),
    f(r.consistencyVerifyMs, 4),
    r.consistencyHashes,
  ]),
)}

**With EduVault's sub-tree cache** (what the running server does):

${md(
  ['Log entries', 'Inclusion proof: make (ms)', 'Consistency proof: make (ms)', 'New tree head after one append (ms)', 'Speed-up for inclusion proofs'],
  merkleRows.map((r) => [int(r.entries), f(r.cachedInclusionProofMs, 4), f(r.cachedConsistencyProofMs, 4), f(r.cachedAppendRootMs, 4), `${int(r.inclusionProofMs / r.cachedInclusionProofMs)}×`]),
)}

## 3. Blockchain cost

Gas measured on Hardhat's EVM; it is the same on Ethereum, Polygon and other EVM chains. "Naive" is the common design that
stores every marksheet hash on chain (\`apps/chain/contracts/bench/NaivePerDocument.sol\`).

${md(
  ['Item', 'Gas'],
  [
    ['Deploy EduVaultAnchor', int(gas.anchorDeploy)],
    ['One anchor (first / later)', `${int(gas.anchorFirst)} / ${int(gas.anchorSteady)}`],
    ['Naive: one marksheet per transaction', int(gas.naivePerDocument)],
    ['Naive: revoke one marksheet', int(gas.naiveRevoke)],
    ...[10, 100, 500].map((b) => [`Naive: batch of ${b}, per marksheet`, int(gas.naiveBatch[b].perDocument)]),
  ],
)}

### Gas per marksheet

${md(
  ['Marksheets per anchor / batch', 'Naive, one tx each', 'Naive, batched', 'Anchoring (this project)', 'Anchoring saves vs naive batched'],
  costRows.map((r) => [
    int(r.marksheetsPerBatch),
    int(r.gasPerMarksheet_naiveOneTxEach),
    int(r.gasPerMarksheet_naiveBatched),
    int(r.gasPerMarksheet_anchor),
    `${(r.anchorSavingVsNaiveBatched * 100).toFixed(1)}%`,
  ]),
)}

Revocations and key changes are free with anchoring (they are log entries); the naive design pays about ${int(gas.naiveRevoke)} gas each.
Anchoring cost is capped by time, not by volume: at one anchor every 5 minutes it is at most 288 anchors
(${int(288 * gas.anchorSteady)} gas) per day, however many marksheets are issued.

### Native-coin cost per 1,000 marksheets (gas price scenarios)

Cost = gas × gas price. Multiply by the coin's market price for money. Gas prices change all the time; these are scenarios, not measurements.

${md(
  ['Marksheets per batch', ...gwei.map((g) => `Naive one tx each @ ${g} gwei`), ...gwei.map((g) => `Anchoring @ ${g} gwei`)],
  costRows.map((r) => [
    int(r.marksheetsPerBatch),
    ...gwei.map((g) => per1000(r.gasPerMarksheet_naiveOneTxEach, g).toFixed(4)),
    ...gwei.map((g) => per1000(r.gasPerMarksheet_anchor, g).toFixed(6)),
  ]),
)}

${liveSection(live, gas, { md, f, int })}
## Limits of these experiments

- Attacks run in a simulation that uses the real verification code, not against the live deployment.
- Network latency is not included in section 2; measure it on the live site or a public test network.
- Gas is exact; money cost depends on the chain's gas and coin prices at the time.
`;
  fs.writeFileSync(path.join(OUT, 'REPORT.md'), report);
  console.log(`\nDone. Results in ${path.relative(ROOT, OUT)}/ (REPORT.md + CSV files).`);
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

export type { SecurityRow };
