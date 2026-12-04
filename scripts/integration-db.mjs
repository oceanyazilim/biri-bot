// Prepares an isolated SQLite database and Prisma client for the repository
// integration tests (tests/integration/*.test.ts). It never touches the main
// generated client or the configured DATABASE_URL.
import { execSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'node_modules', '.ocean-integration');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const source = readFileSync(join(root, 'prisma', 'schema.prisma'), 'utf8');
const schema = source
  .replace('provider = "postgresql"', 'provider = "sqlite"')
  .replace('url      = env("DATABASE_URL")', 'url      = "file:./integration.db"')
  .replace('provider = "prisma-client-js"', `provider = "prisma-client-js"\n  output   = "${join(outDir, 'client').split(String.fromCharCode(92)).join('/')}"`);
const schemaPath = join(outDir, 'schema.prisma');
writeFileSync(schemaPath, schema);

const run = (cmd) => execSync(cmd, { stdio: 'inherit', cwd: root, env: { ...process.env, PRISMA_HIDE_UPDATE_MESSAGE: '1' } });
run(`npx prisma generate --schema "${schemaPath}"`);
run(`npx prisma db push --skip-generate --schema "${schemaPath}"`);
console.log(`Integration database ready: ${join(outDir, 'integration.db')}`);
