import { startCoreServer } from './core/index.ts';
import { writeSync } from 'node:fs';

const app = startCoreServer({ port: 0 });
let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await app.stop();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
await app.bootReady;
writeSync(1, `\nNION_PORT=${app.port}\n`);
