import test from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { FileSitePolicy } from '../../src/adapters/sitePolicy.ts';

async function setup(policy: unknown): Promise<{ file: string; adapter: FileSitePolicy }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'site-policy-'));
  const file = path.join(dir, 'policy.json');
  await fs.writeFile(file, JSON.stringify(policy, null, 2) + '\n', 'utf8');
  return { file, adapter: new FileSitePolicy(file) };
}

const read = async (f: string) => JSON.parse(await fs.readFile(f, 'utf8'));

test('add puts alias under owner and writes a backup of the previous file', async () => {
  const original = { ownerTargets: { acme: ['old'] } };
  const { file, adapter } = await setup(original);
  const before = await fs.readFile(file, 'utf8');
  assert.equal(await adapter.addAliasTarget('acme', 'acme-site'), true);
  assert.deepEqual((await read(file)).ownerTargets.acme, ['old', 'acme-site']);
  assert.equal(await fs.readFile(`${file}.bak`, 'utf8'), before);
});

test('add twice keeps one copy and reports false the second time', async () => {
  const { file, adapter } = await setup({ ownerTargets: {} });
  assert.equal(await adapter.addAliasTarget('acme', 'acme-site'), true);
  const after = await fs.readFile(file, 'utf8');
  assert.equal(await adapter.addAliasTarget('acme', 'acme-site'), false);
  assert.equal(await fs.readFile(file, 'utf8'), after);
  assert.deepEqual((await read(file)).ownerTargets.acme, ['acme-site']);
});

test('remove deletes only that alias and leaves other owners untouched', async () => {
  const other = { globex: ['g1', 'g2'], initech: ['x'] };
  const { file, adapter } = await setup({ ownerTargets: { acme: ['a', 'acme-site'], ...other } });
  await adapter.removeAliasTarget('acme', 'acme-site');
  const out = await read(file);
  assert.deepEqual(out.ownerTargets.acme, ['a']);
  assert.equal(JSON.stringify(out.ownerTargets.globex), JSON.stringify(other.globex));
  assert.equal(JSON.stringify(out.ownerTargets.initech), JSON.stringify(other.initech));
});

test('remove of a missing alias changes nothing', async () => {
  const { file, adapter } = await setup({ ownerTargets: { acme: ['a'] } });
  const before = await fs.readFile(file, 'utf8');
  assert.equal(await adapter.removeAliasTarget('acme', 'nope'), false);
  assert.equal(await fs.readFile(file, 'utf8'), before);
});
