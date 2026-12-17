import { existsSync } from 'node:fs';
import { createServer, connect } from 'node:net';
import { join, resolve } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';

const credentials = { user: 'postgres', password: 'postgres' };

export function isPortOpen(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host: '127.0.0.1' });
    socket.once('connect', () => {
      socket.destroy();
      done(true);
    });
    socket.once('error', () => done(false));
  });
}

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

export async function startPostgres(directory: string, port: number, persistent: boolean) {
  const databaseDir = resolve(directory);
  const errors: string[] = [];
  const postgres = new EmbeddedPostgres({
    databaseDir,
    port,
    persistent,
    ...credentials,
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-c', 'max_connections=200'],
    onLog: () => {},
    onError: (message) => errors.push(String(message)),
  });
  try {
    if (!existsSync(join(databaseDir, 'PG_VERSION'))) await postgres.initialise();
    await postgres.start();
  } catch (error) {
    throw new Error(`PostgreSQL did not start: ${error ?? ''}\n${errors.slice(-5).join('\n')}`);
  }
  const url = (database: string) =>
    `postgres://${credentials.user}:${credentials.password}@localhost:${port}/${database}`;
  return { url, stop: () => postgres.stop() };
}
