/**
 * Creates the EduVault root key: the offline key that certifies college signing keys.
 *
 *   npm run root-key                      asks for a password
 *   npm run root-key -- --out D:\keys     saves the key file in another folder (e.g. a USB drive)
 *   npm run root-key -- --force           replaces an existing root key (every certificate must then be made again)
 *
 * The private key is saved ONLY in a password-protected file. The server never receives it.
 * The public key is written to ROOT_PUBLIC_KEY (EduVault) and EDUVAULT_ROOT_PUBLIC_KEY (EduBridge).
 * The password can also come from the ROOT_KEY_PASSWORD environment variable.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { KEY_FILE_PBKDF2_ITERATIONS, rootKeyIdFromFingerprint, type KeyFile } from '@eduvault/shared';
import { fingerprintOf } from '../modules/institutions/keys';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
const ENV_FILES = [
  { file: path.join(repoRoot, 'apps/eduvault-api/.env'), name: 'ROOT_PUBLIC_KEY' },
  { file: path.join(repoRoot, 'apps/edubridge-api/.env'), name: 'EDUVAULT_ROOT_PUBLIC_KEY' },
];

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

function ask(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    // Hide what is typed: one * per character. When readline redraws the line (for example after
    // Backspace) it writes the prompt followed by the typed text, so only the prompt is kept.
    const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    out._writeToOutput = (s: string) => {
      const i = s.indexOf(question);
      if (i >= 0) out.output.write(s.slice(0, i + question.length) + '*'.repeat(s.length - i - question.length));
      else if (s.startsWith('\x1b') || /[\r\n]/.test(s)) out.output.write(s); // cursor moves and Enter
      else out.output.write('*'.repeat(s.length));
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
  });
}

function readEnvValue(file: string, name: string) {
  if (!fs.existsSync(file)) return '';
  const m = fs.readFileSync(file, 'utf8').match(new RegExp(`^${name}=(.*)$`, 'm'));
  return m?.[1].trim() ?? '';
}

function writeEnvValue(file: string, name: string, value: string) {
  if (!fs.existsSync(file)) return false;
  const text = fs.readFileSync(file, 'utf8');
  const line = `${name}=${value}`;
  const re = new RegExp(`^${name}=.*$`, 'm');
  fs.writeFileSync(file, re.test(text) ? text.replace(re, line) : `${text.replace(/\s*$/, '')}\n${line}\n`);
  return true;
}

/** Same format the EduVault website reads (Web Crypto: AES-GCM ciphertext followed by its tag). */
export function encryptKeyFile(seed: Buffer, publicKey: string, keyId: string, password: string): KeyFile {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const aesKey = crypto.pbkdf2Sync(password, salt, KEY_FILE_PBKDF2_ITERATIONS, 32, 'sha256');
  const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
  const data = Buffer.concat([cipher.update(seed), cipher.final(), cipher.getAuthTag()]);
  return {
    format: 'eduvault.key-file/v1',
    purpose: 'ROOT',
    keyId,
    label: 'EduVault root key',
    algorithm: 'Ed25519',
    publicKey,
    createdAt: new Date().toISOString(),
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KEY_FILE_PBKDF2_ITERATIONS, salt: salt.toString('base64url') },
    cipher: { name: 'AES-GCM', iv: iv.toString('base64url') },
    encryptedSecretKey: data.toString('base64url'),
  };
}

async function main() {
  const existing = readEnvValue(ENV_FILES[0].file, ENV_FILES[0].name);
  if (existing && !flag('--force')) {
    console.error('A root key is already set (ROOT_PUBLIC_KEY in apps/eduvault-api/.env).');
    console.error('Creating a new one means every college key must be certified again. Use --force if you really want that.');
    process.exit(1);
  }

  let password = process.env.ROOT_KEY_PASSWORD ?? '';
  if (!password) {
    password = await ask('Choose a password for the root key file (at least 12 characters): ');
    const again = await ask('Type it again: ');
    if (password !== again) {
      console.error('The passwords do not match.');
      process.exit(1);
    }
  }
  if (password.length < 12) {
    console.error('Use at least 12 characters.');
    process.exit(1);
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const jwk = privateKey.export({ format: 'jwk' });
  const seed = Buffer.from(jwk.d!, 'base64url');
  const rawPublic = jwk.x!;
  const fingerprint = fingerprintOf(publicKey.export({ type: 'spki', format: 'pem' }).toString());
  const keyId = rootKeyIdFromFingerprint(fingerprint);

  const outDir = path.resolve(option('--out') ?? repoRoot);
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${keyId}.eduvault-key.json`);
  fs.writeFileSync(outFile, JSON.stringify(encryptKeyFile(seed, rawPublic, keyId, password), null, 2), { mode: 0o600 });
  seed.fill(0);

  const written = ENV_FILES.filter((e) => writeEnvValue(e.file, e.name, rawPublic));

  console.log('\n✅ Root key created');
  console.log(`   Key ID:       ${keyId}`);
  console.log(`   Fingerprint:  ${fingerprint}`);
  console.log(`   Public key:   ${rawPublic}`);
  console.log(`   Private key:  ${outFile} (password-protected)`);
  for (const e of ENV_FILES) {
    const done = written.includes(e);
    console.log(`   ${done ? 'Saved to' : 'Add to  '}     ${path.relative(repoRoot, e.file)}  →  ${e.name}=${done ? '…' : rawPublic}`);
  }
  console.log('\nNext:');
  console.log('  1. Move the key file to a USB drive or another safe place. Keep a second copy. Never upload it.');
  console.log('  2. On a hosted server, set the two variables above by hand. Never copy EduBridge\u2019s value from EduVault.');
  console.log('  3. Restart the APIs, then certify college keys on the EduVault "Key certificates" page.');
}

// Run only when started as a script, so tests can import encryptKeyFile.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('❌ Could not create the root key', err);
    process.exit(1);
  });
}
