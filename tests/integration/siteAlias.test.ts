import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = path.join(root, 'tests/fixtures/site-policy.json');

// Runs one site action in a child node process under the same `flock -x` that
// bin/edgectl holds, with the real service and policy adapter and a fake container runner.
const RUNNER = `
import { createSite, removeSite } from ${JSON.stringify(path.join(root, 'src/application/siteService.ts'))};
import { FileSitePolicy } from ${JSON.stringify(path.join(root, 'src/adapters/sitePolicy.ts'))};
import * as fs from 'node:fs';
const [action, policyPath, storePath] = process.argv.slice(1);
const records = fs.existsSync(storePath) ? JSON.parse(fs.readFileSync(storePath, 'utf8')) : {};
const policy = new FileSitePolicy(policyPath);
const ports = {
  policy,
  container: { ensureContainer() {}, removeContainer() {}, copyDist() {} },
  route: { registerRoute() {}, unregisterRoute() {} },
  store: {
    get: (o, n) => records[o + '/' + n],
    put: (r) => { records[r.owner + '/' + r.name] = r; fs.writeFileSync(storePath, JSON.stringify(records)); },
    delete: (o, n) => { delete records[o + '/' + n]; fs.writeFileSync(storePath, JSON.stringify(records)); },
  },
};
const spec = { owner: 'acme', name: 'docs', dist: './dist' };
if (action === 'create') console.log(JSON.stringify(await createSite(spec, ports)));
else await removeSite(spec, ports);
`;

async function act(dir: string, action: 'create' | 'remove'): Promise<string> {
  const { stdout } = await run('flock', [
    '-x', path.join(dir, 'edge.lock'),
    process.execPath, '--input-type=module', '-e', RUNNER,
    action, path.join(dir, 'policy.json'), path.join(dir, 'sites.json'),
  ]);
  return stdout.trim();
}

test('site create then remove round-trips policy.json ownerTargets', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'site-alias-'));
  try {
    const policyFile = path.join(dir, 'policy.json');
    await fs.copyFile(fixture, policyFile);
    const original = JSON.parse(await fs.readFile(fixture, 'utf8'));

    const first = JSON.parse(await act(dir, 'create'));
    assert.equal(first.aliasAdded, true);
    const afterCreateRaw = await fs.readFile(policyFile, 'utf8');
    const afterCreate = JSON.parse(afterCreateRaw);
    assert.deepEqual(afterCreate.ownerTargets.acme, [...original.ownerTargets.acme, 'acme-docs']);
    assert.deepEqual(afterCreate.ownerTargets.globex, original.ownerTargets.globex);
    await fs.access(`${policyFile}.bak`);

    const second = JSON.parse(await act(dir, 'create'));
    assert.equal(second.aliasAdded, false);
    assert.equal(await fs.readFile(policyFile, 'utf8'), afterCreateRaw);

    await act(dir, 'remove');
    const afterRemove = JSON.parse(await fs.readFile(policyFile, 'utf8'));
    assert.deepEqual(afterRemove.ownerTargets, original.ownerTargets);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
