/**
 * Deploys EduVaultAnchor.
 *
 *   Local:    npm run dev -w @edubridge/chain        (starts a local chain and runs this)
 *   Testnet:  npm run deploy:amoy -w @edubridge/chain (needs DEPLOYER_PRIVATE_KEY in apps/chain/.env)
 *
 * The operator (the only account allowed to add anchors) is OPERATOR_ADDRESS, or the deployer.
 * On the local chain the settings are written into both apps' .env files. For a test network they are
 * printed, to be set by hand on the servers.
 */
const fs = require('node:fs');
const path = require('node:path');
const hre = require('hardhat');

const REPO = path.resolve(__dirname, '../../..');
/** Hardhat's first built-in account. Public test key, known to everyone: only for the local chain. */
const LOCAL_OPERATOR_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function setEnv(file, values) {
  if (!fs.existsSync(file)) return false;
  let text = fs.readFileSync(file, 'utf8');
  for (const [name, value] of Object.entries(values)) {
    const re = new RegExp(`^${name}=.*$`, 'm');
    const line = `${name}=${value}`;
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\s*$/, '')}\n${line}\n`;
  }
  fs.writeFileSync(file, text);
  return true;
}

async function main() {
  const { ethers, network } = hre;
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error('No deployer account. Set DEPLOYER_PRIVATE_KEY in apps/chain/.env');
  const operator = process.env.OPERATOR_ADDRESS || deployer.address;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);

  const contract = await (await ethers.getContractFactory('EduVaultAnchor')).deploy(operator);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  const receipt = await contract.deploymentTransaction().wait();

  const info = { network: network.name, chainId, address, operator, deployer: deployer.address, txHash: receipt.hash, block: receipt.blockNumber, deployedAt: new Date().toISOString() };
  fs.mkdirSync(path.join(__dirname, '../deployments'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, `../deployments/${network.name}.json`), JSON.stringify(info, null, 2));

  console.log(`\n✅ EduVaultAnchor deployed on ${network.name} (chain ${chainId})`);
  console.log(`   Contract: ${address}`);
  console.log(`   Operator: ${operator}`);
  console.log(`   Gas used: ${receipt.gasUsed}`);

  const rpc = network.config.url ?? 'http://127.0.0.1:8545';
  if (chainId === 31337) {
    const vault = setEnv(path.join(REPO, 'apps/eduvault-api/.env'), {
      CHAIN_RPC_URL: rpc,
      CHAIN_NAME: 'Local Hardhat chain',
      CHAIN_OPERATOR_KEY: LOCAL_OPERATOR_KEY,
      ANCHOR_CONTRACT: address,
    });
    const bridge = setEnv(path.join(REPO, 'apps/edubridge-api/.env'), { CHAIN_RPC_URL: rpc, CHAIN_NAME: 'Local Hardhat chain', ANCHOR_CONTRACT: address });
    // The college log monitor reads the chain from the browser.
    const webEnv = path.join(REPO, 'apps/eduvault-web/.env.local');
    if (!fs.existsSync(webEnv)) fs.writeFileSync(webEnv, '');
    setEnv(webEnv, { VITE_CHAIN_RPC_URL: rpc, VITE_ANCHOR_CONTRACT: address });
    console.log(`   Settings written to: ${[vault && 'apps/eduvault-api/.env', bridge && 'apps/edubridge-api/.env', 'apps/eduvault-web/.env.local'].filter(Boolean).join(', ')}`);
    console.log('   Restart the two APIs if they were already running.');
  } else {
    console.log('\nSet these by hand:');
    console.log('  eduvault-api:');
    console.log(`    CHAIN_RPC_URL=${rpc}`);
    console.log(`    CHAIN_NAME=${network.name === 'amoy' ? 'Polygon Amoy test network' : 'Ethereum Sepolia test network'}`);
    console.log('    CHAIN_OPERATOR_KEY=<private key of the operator wallet>');
    console.log(`    ANCHOR_CONTRACT=${address}`);
    console.log('  edubridge-api:');
    console.log(`    CHAIN_RPC_URL=${rpc}`);
    console.log(`    ANCHOR_CONTRACT=${address}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
