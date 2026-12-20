import { resolve } from 'node:path';
import { buildApp } from './app.ts';
import { ConfigError } from './schema.ts';

const root = resolve(import.meta.dirname, '..');
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '127.0.0.1';

// Set by start.sh: outlive the terminal. Node resets the ignored SIGHUP that nohup would pass on.
if (process.env.KICKPAGE_BACKGROUND === '1') process.on('SIGHUP', () => {});

try {
  const app = await buildApp({
    configDir: resolve(process.env.CONFIG_DIR || resolve(root, 'config')),
    staticDir: resolve(root, 'dist/web'),
    allowPrivate: process.env.ALLOW_PRIVATE_RSS_URLS === 'true',
    allowedHosts: process.env.ALLOWED_HOSTS?.split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  });
  await app.listen({ port, host });
  console.log(`KickPage listening on http://${host.includes(':') ? `[${host}]` : host}:${port}`);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void app.close().then(() => process.exit(0)));
  }
} catch (error) {
  console.error(error instanceof ConfigError ? `Invalid configuration:\n${error.message}` : error);
  process.exit(1);
}
