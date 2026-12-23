import { resolve } from 'node:path';
import { buildApp } from './app.ts';
import { prepareDataDir } from './data-dir.ts';
import { ConfigError } from './schema.ts';

const root = resolve(import.meta.dirname, '..');
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || '127.0.0.1';

// Set by start.sh: outlive the terminal. Node resets the ignored SIGHUP that nohup would pass on.
if (process.env.KICKPAGE_BACKGROUND === '1') process.on('SIGHUP', () => {});

try {
  // Your data lives outside the tracked source files (default ./data), so updates never touch it.
  const explicit = Boolean(process.env.CONFIG_DIR);
  const configDir = resolve(process.env.CONFIG_DIR || resolve(root, 'data'));
  const prepared = await prepareDataDir({
    dir: configDir,
    exampleDir: resolve(root, 'config.example'),
    legacyDir: explicit ? undefined : resolve(root, 'config'),
  });
  if (prepared) console.log(prepared);
  console.log(`Data directory: ${configDir}`);
  const app = await buildApp({
    configDir,
    staticDir: resolve(root, 'dist/web'),
    allowPrivate: process.env.ALLOW_PRIVATE_RSS_URLS === 'true',
    openRouterKey: process.env.OPENROUTER_API_KEY || undefined,
    allowedHosts: process.env.ALLOWED_HOSTS?.split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    auth: {
      passwordHash: process.env.KICKPAGE_PASSWORD_HASH || undefined,
      password: process.env.KICKPAGE_PASSWORD || undefined,
      secret: process.env.KICKPAGE_SESSION_SECRET || undefined,
      sessionDays: Number(process.env.KICKPAGE_SESSION_DAYS) || undefined,
    },
    trustProxy: process.env.TRUST_PROXY === 'true',
    statusAllow: process.env.STATUS_ALLOW_CIDRS?.split(','),
  });
  await app.listen({ port, host });
  console.log(`KickPage listening on http://${host.includes(':') ? `[${host}]` : host}:${port}`);
  const loginOn = Boolean(process.env.KICKPAGE_PASSWORD_HASH || process.env.KICKPAGE_PASSWORD);
  console.log(loginOn ? 'Login: required' : 'Login: off (anyone who can reach this port can change everything)');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => void app.close().then(() => process.exit(0)));
  }
} catch (error) {
  console.error(error instanceof ConfigError ? `Invalid configuration:\n${error.message}` : error instanceof Error && /STATUS_ALLOW_CIDRS/.test(error.message) ? error.message : error);
  process.exit(1);
}
