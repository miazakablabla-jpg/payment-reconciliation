import { spawn, type ChildProcess } from 'node:child_process';

const shopPort = process.env.PORT || process.env.SHOP_PORT || '3000';
const operatorPort = process.env.OPERATOR_PORT || '4000';
const env = {
  ...process.env,
  SHOP_PORT: shopPort,
  OPERATOR_PORT: operatorPort,
  OPERATOR_URL: process.env.OPERATOR_URL || `http://127.0.0.1:${operatorPort}`,
  WEBHOOK_URL: process.env.WEBHOOK_URL || `http://127.0.0.1:${shopPort}/webhooks/operator`,
};

const services: ChildProcess[] = ['src/operator/main.ts', 'src/shop/main.ts'].map((file) =>
  spawn(process.execPath, [file], { env, stdio: 'inherit' }),
);

let stopping = false;
async function shutdown(code: number): Promise<void> {
  if (stopping) return;
  stopping = true;
  await Promise.all(
    services.map(
      (service) =>
        new Promise<void>((done) => {
          if (service.exitCode !== null || service.signalCode !== null) return done();
          service.once('exit', () => done());
          service.kill('SIGTERM');
        }),
    ),
  );
  process.exitCode = code;
}

for (const service of services) service.once('exit', (code) => void shutdown(code ?? 1));
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(0));
