import { startPostgres } from './postgres.ts';

const [directory, port] = process.argv.slice(2);
const postgres = await startPostgres(directory!, Number(port), true);

let stopping = false;
async function stop(): Promise<void> {
  if (stopping) return;
  stopping = true;
  await postgres.stop();
  process.exitCode = 0;
  if (process.connected) process.disconnect();
}

process.removeAllListeners('SIGTERM');
process.on('SIGTERM', () => void stop());
process.on('disconnect', () => void stop());
process.send?.({ url: postgres.url('') });
