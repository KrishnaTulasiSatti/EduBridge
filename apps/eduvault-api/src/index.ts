import { createApp } from './app';
import { connectDB, disconnectDB } from './config/db';
import { env } from './config/env';
import { migrateLegacyKeys } from './modules/institutions/signingKeys.service';
import { startAnchoring } from './modules/transparency/anchor';
import { reconcileLog } from './modules/transparency/log';
import { ADMIN_EMAIL, seedAdmin } from './scripts/seedData';

async function main() {
  const inMemory = await connectDB();
  if (inMemory) {
    await seedAdmin();
    console.log('🧪 EduVault is using in-memory MongoDB (data resets on restart). Set MONGODB_URI in .env to keep data.');
    console.log(`   Administrator: ${ADMIN_EMAIL}. Institutions register on the EduVault website.`);
  }
  const migrated = await migrateLegacyKeys();
  if (migrated) console.log(`🔑 Retired the server-held signing keys of ${migrated} institution(s). Each college now creates its own key.`);
  const logged = await reconcileLog();
  if (logged) console.log(`📜 Added ${logged} earlier event(s) to the transparency log.`);
  if (startAnchoring()) console.log(`⛓️  Anchoring the log on ${env.CHAIN_NAME} every ${env.ANCHOR_INTERVAL_MINUTES} min (contract ${env.ANCHOR_CONTRACT})`);
  if (!env.ROOT_PUBLIC_KEY) console.warn('⚠️  ROOT_PUBLIC_KEY is not set, so college keys cannot be certified. Run: npm run root-key');

  const server = createApp().listen(env.PORT, () => {
    console.log(`🔐 EduVault API running on http://localhost:${env.PORT}`);
  });

  const shutdown = async () => {
    server.close();
    await disconnectDB();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('❌ Failed to start EduVault API', err);
  process.exit(1);
});
