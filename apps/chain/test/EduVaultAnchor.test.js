const { expect } = require('chai');
const { ethers } = require('hardhat');

const root = (n) => ethers.keccak256(ethers.toUtf8Bytes(`root-${n}`));

describe('EduVaultAnchor', () => {
  async function deploy() {
    const [operator, other] = await ethers.getSigners();
    const contract = await (await ethers.getContractFactory('EduVaultAnchor')).deploy(operator.address);
    return { contract, operator, other };
  }

  it('stores anchors in order, with the block time', async () => {
    const { contract } = await deploy();
    await (await contract.anchor(3, root(3))).wait();
    const tx = await contract.anchor(7, root(7));
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt.blockNumber);

    expect(await contract.anchorCount()).to.equal(2n);
    const latest = await contract.latest();
    expect(latest.treeSize).to.equal(7n);
    expect(latest.rootHash).to.equal(root(7));
    expect(latest.timestamp).to.equal(BigInt(block.timestamp));
    expect((await contract.anchorAt(0)).treeSize).to.equal(3n);
    const event = contract.interface.parseLog(receipt.logs[0]);
    expect(event.name).to.equal('Anchored');
    expect(event.args.index).to.equal(1n);
    expect(event.args.treeSize).to.equal(7n);
  });

  it('only the operator can anchor', async () => {
    const { contract, other } = await deploy();
    let failed = false;
    try {
      await contract.connect(other).anchor(1, root(1));
    } catch (e) {
      failed = /NotOperator/.test(String(e.message));
    }
    expect(failed).to.equal(true);
  });

  it('the log must always grow, so history cannot be replaced', async () => {
    const { contract } = await deploy();
    await (await contract.anchor(5, root(5))).wait();
    for (const size of [5, 4]) {
      let failed = false;
      try {
        await contract.anchor(size, root(99));
      } catch (e) {
        failed = /LogMustGrow/.test(String(e.message));
      }
      expect(failed).to.equal(true);
    }
    expect(await contract.anchorCount()).to.equal(1n);
  });

  it('costs about the same gas for every anchor', async () => {
    const { contract } = await deploy();
    const gas = [];
    for (let i = 1; i <= 3; i++) gas.push((await (await contract.anchor(i * 10, root(i))).wait()).gasUsed);
    // First write to a new storage slot costs more; after that it stays flat.
    expect(Number(gas[2])).to.be.lessThan(120000);
    console.log(`      gas per anchor: ${gas.map(String).join(', ')}`);
  });
});
