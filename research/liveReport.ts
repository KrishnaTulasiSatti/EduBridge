import type { LiveResult } from './live';

type Fmt = {
  md: (head: string[], rows: (string | number)[][]) => string;
  f: (n: number, d?: number) => string;
  int: (n: number) => string;
};

/** Section 4 of REPORT.md: the deployed system on the public network. */
export function liveSection(live: LiveResult | null, gas: { anchorFirst: number; anchorSteady: number; anchorDeploy: number }, { md, f, int }: Fmt) {
  if (!live) return '## 4. Live public network\n\nSkipped (run without `offline`).\n';
  if (!live.available) return `## 4. Live public network\n\nNot available in this run: ${live.reason}\n`;

  const realGas = live.anchors.map((a) => a.gasUsed).filter((g): g is number => !!g);
  const avgReal = realGas.length ? realGas.reduce((a, b) => a + b, 0) / realGas.length : 0;
  const code = (s: string) => '`' + s + '`';

  const anchorsTable = md(
    ['Anchor', 'Log entries', 'Block time (UTC)', 'Gas used', 'Fee (Sepolia ETH)', 'Transaction'],
    live.anchors.map((a) => [
      a.index,
      a.treeSize,
      a.timestamp.replace('T', ' ').slice(0, 19),
      a.gasUsed ? int(a.gasUsed) : '–',
      a.feeEth !== undefined ? a.feeEth.toExponential(3) : '–',
      a.txHash ? code(`${a.txHash.slice(0, 18)}…`) : '–',
    ]),
  );
  const gasTable = md(
    ['Item', 'Local EVM (Hardhat)', `Public network (${live.network.name})`],
    [
      ['Deploy EduVaultAnchor (gas)', int(gas.anchorDeploy), live.deployment ? int(live.deployment.gasUsed) : '–'],
      ['One anchor (gas)', `${int(gas.anchorFirst)} first / ${int(gas.anchorSteady)} later`, avgReal ? int(avgReal) : '–'],
    ],
  );
  const reqTable = md(
    ['Request', 'Median (ms)', '95th percentile (ms)'],
    live.requests.map((r) => [r.request, f(r.medianMs), f(r.p95Ms)]),
  );
  const e2eTable = md(
    ['Design', 'Network requests', 'Median (ms)', '95th percentile (ms)', 'All proofs valid'],
    live.endToEnd.map((e) => [`**${e.model}**`, e.requests, f(e.medianMs), f(e.p95Ms), e.proofsValid ? 'yes' : 'NO']),
  );

  return `## 4. Live public network (${live.network.name})

The deployed system, measured over the internet: EduVault on Render (${code(live.network.eduvault)}) and the EduVaultAnchor
contract ${code(live.network.contract)} on ${live.network.name} (chain ${live.network.chainId}), read through the public RPC
${code(live.network.rpc)}. Read-only: nothing was written. The live log had ${live.log.treeSize} entries.

### Real anchors on the public chain

${anchorsTable}

${gasTable}

The same contract costs more on ${live.network.name} because the public network applies newer, higher charges for writing new
state. Batching therefore matters even more on a real network: at ${avgReal ? int(avgReal) : '–'} gas per anchor, 100 marksheets
per anchor cost about ${avgReal ? int(avgReal / 100) : '–'} gas each.

### Latency of each network request (median of ${live.requests[0]?.n ?? 0})

${reqTable}

### End-to-end verification over the internet

The exact network requests each design makes for one live marksheet, in EduBridge's order, with every signature and proof verified.

${e2eTable}

Network round trips dominate: the cryptography itself takes well under 1 ms (section 2). Design C's extra time comes from
reading anchors from the public chain. EduBridge only reads anchors, so a slow chain never delays EduVault's writes.
`;
}
