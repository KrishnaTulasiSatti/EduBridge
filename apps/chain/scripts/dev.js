/**
 * Starts a local blockchain on http://127.0.0.1:8545 and deploys EduVaultAnchor to it.
 * The local chain starts empty every time; the contract always gets the same address.
 * Stop it with Ctrl + C.
 */
const { spawn } = require('node:child_process');
const path = require('node:path');

const cwd = path.resolve(__dirname, '..');
const hardhat = path.join(require.resolve('hardhat/package.json'), '..', 'internal', 'cli', 'bootstrap.js');

const node = spawn(process.execPath, [hardhat, 'node'], { cwd, stdio: ['ignore', 'pipe', 'inherit'] });
let deployed = false;

node.stdout.on('data', (chunk) => {
  const text = chunk.toString();
  // Keep the console readable: hide the long list of test accounts Hardhat prints.
  if (!deployed && /Started HTTP and WebSocket JSON-RPC server/.test(text)) {
    console.log('⛓️  Local chain running on http://127.0.0.1:8545');
    deployed = true;
    const deploy = spawn(process.execPath, [hardhat, 'run', 'scripts/deploy.js', '--network', 'localhost'], { cwd, stdio: 'inherit' });
    deploy.on('exit', (code) => code !== 0 && console.error('Deploy failed'));
  } else if (deployed && /eth_sendRawTransaction|eth_sendTransaction/.test(text)) {
    process.stdout.write('⛓️  anchor transaction received\n');
  }
});

const stop = () => {
  node.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
node.on('exit', (code) => process.exit(code ?? 0));
