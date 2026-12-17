import { spawn } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freePort, startPostgres } from './postgres.ts';

const requested = process.argv.slice(2);
const files = requested.length
  ? requested
  : (await readdir('test')).filter((file) => file.endsWith('.test.ts')).map((file) => join('test', file));

let stop = async () => {};
let databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) {
  const directory = await mkdtemp(join(tmpdir(), 'payments-test-'));
  const postgres = await startPostgres(join(directory, 'data'), await freePort(), false);
  stop = postgres.stop;
  databaseUrl = postgres.url('postgres');
}

const child = spawn(process.execPath, ['--test', '--test-reporter=spec', ...files], {
  env: { ...process.env, TEST_DATABASE_URL: databaseUrl },
  stdio: 'inherit',
});
const code = await new Promise<number>((done) => child.once('exit', (value) => done(value ?? 1)));
await stop();
process.exitCode = code;
