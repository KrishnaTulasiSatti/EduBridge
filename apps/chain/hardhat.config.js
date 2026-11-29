require('dotenv').config();
require('@nomicfoundation/hardhat-ethers');

/**
 * Networks:
 *  - hardhat / localhost: a free chain on this computer (`npm run dev -w @edubridge/chain`).
 *  - amoy (Polygon test network) and sepolia (Ethereum test network): public test chains.
 *    Put DEPLOYER_PRIVATE_KEY (a test-only wallet with free test coins) in apps/chain/.env.
 */
const deployer = process.env.DEPLOYER_PRIVATE_KEY ? [process.env.DEPLOYER_PRIVATE_KEY] : [];

module.exports = {
  solidity: { version: '0.8.24', settings: { optimizer: { enabled: true, runs: 200 } } },
  networks: {
    localhost: { url: 'http://127.0.0.1:8545' },
    amoy: { url: process.env.AMOY_RPC_URL || 'https://rpc-amoy.polygon.technology', chainId: 80002, accounts: deployer },
    sepolia: { url: process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com', chainId: 11155111, accounts: deployer },
  },
};
