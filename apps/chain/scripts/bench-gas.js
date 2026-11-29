/**
 * Experiment 3 (gas). Runs on Hardhat's built-in EVM: gas use is deterministic and the same on any
 * EVM chain (Ethereum, Polygon...). Writes JSON to GAS_OUT (default: stdout).
 *
 *   npx hardhat run scripts/bench-gas.js
 */
const fs = require('node:fs');
const { ethers } = require('hardhat');

const h = (i) => ethers.keccak256(ethers.toUtf8Bytes(`doc-${i}-${Math.random()}`));
const gasOf = async (txPromise) => Number((await (await txPromise).wait()).gasUsed);

async function main() {
  const [op] = await ethers.getSigners();
  const out = {};

  const Anchor = await ethers.getContractFactory('EduVaultAnchor');
  const anchor = await Anchor.deploy(op.address);
  out.anchorDeploy = Number((await anchor.deploymentTransaction().wait()).gasUsed);
  const anchors = [];
  for (let i = 1; i <= 21; i++) anchors.push(await gasOf(anchor.anchor(i * 100, h(i))));
  out.anchorFirst = anchors[0];
  out.anchorSteady = Math.round(anchors.slice(1).reduce((a, b) => a + b, 0) / (anchors.length - 1));

  const Naive = await ethers.getContractFactory('NaivePerDocument');
  const naive = await Naive.deploy(op.address);
  out.naiveDeploy = Number((await naive.deploymentTransaction().wait()).gasUsed);
  const singles = [];
  for (let i = 0; i < 20; i++) singles.push(await gasOf(naive.register(h(i))));
  out.naivePerDocument = Math.round(singles.reduce((a, b) => a + b, 0) / singles.length);
  out.naiveRevoke = await gasOf(naive.revoke(h(0)));

  out.naiveBatch = {};
  for (const size of [10, 100, 500]) {
    const g = await gasOf(naive.registerBatch(Array.from({ length: size }, (_, i) => h(`${size}-${i}`))));
    out.naiveBatch[size] = { total: g, perDocument: Math.round(g / size) };
  }

  const json = JSON.stringify(out, null, 2);
  if (process.env.GAS_OUT) fs.writeFileSync(process.env.GAS_OUT, json);
  else console.log(json);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
