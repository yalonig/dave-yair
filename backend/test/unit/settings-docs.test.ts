import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config';

/**
 * Review finding: most settings in the README were silently ignored, because
 * docker compose did not pass them to the backend. This keeps the three places
 * in step: every setting the code reads (except the ones compose sets itself)
 * is passed by compose with the code's default, and listed in the README's
 * table with the same default.
 */
const root = join(__dirname, '../../..');
const compose = readFileSync(join(root, 'docker-compose.yml'), 'utf8');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const SET_BY_COMPOSE = ['DATABASE_URL', 'INVENTORY_API_URL', 'BACKEND_PORT', 'SIM_WEBHOOK_SECRET'];

const defaults = loadConfig({ DATABASE_URL: 'postgres://x@y/z', SIM_WEBHOOK_SECRET: 's' });
const settings = Object.entries(defaults)
  .filter(([key]) => !SET_BY_COMPOSE.includes(key))
  .map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : String(value)] as const);

describe('settings: code, docker compose and README agree', () => {
  it.each(settings)('%s is passed by compose with the default %s', (key, value) => {
    expect(compose).toContain(`${key}: \${${key}:-${value}}`);
  });
  it.each(settings)('%s is in the README table with the default %s', (key, value) => {
    const row = readme.split('\n').find((line) => line.startsWith('|') && line.includes(`\`${key}\``));
    expect(row, `no README row for ${key}`).toBeDefined();
    // Rows like "`A` / `B` | `1` / `2`" pair names and defaults in order.
    const [names, values] = row!.split('|').slice(1, 3);
    const keys = [...names.matchAll(/`([A-Z_]+)`/g)].map((m) => m[1]);
    const vals = [...values.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
    expect(vals[keys.indexOf(key)]).toBe(value);
  });
});
