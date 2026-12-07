import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SiteContainerAdapter } from '../../src/adapters/siteContainer.ts';
import { siteContainerName, type SiteSpec } from '../../src/domain/site.ts';

const spec: SiteSpec = { owner: 'acme', name: 'blog', dist: '/unused' };
const name = siteContainerName(spec.owner, spec.name);

function fake(existing: string[] = []) {
  const calls: string[][] = [];
  const run = async (_cmd: string, args: string[]): Promise<string> => {
    calls.push(args);
    return args[0] === 'ps' ? existing.join('\n') : '';
  };
  return { calls, run };
}

test('docker run uses EDGEKIT_NETWORK, derived name and defaults', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-'));
  const f = fake();
  const a = new SiteContainerAdapter({ run: f.run, sitesDir: dir, env: { EDGEKIT_NETWORK: 'edge-test' } });
  await a.ensureContainer(name, spec);
  const runCall = f.calls.find((c) => c[0] === 'run');
  assert.ok(runCall);
  assert.equal(runCall[runCall.indexOf('--network') + 1], 'edge-test');
  assert.equal(runCall[runCall.indexOf('--name') + 1], name);
  assert.equal(runCall[runCall.indexOf('--restart') + 1], 'unless-stopped');
  assert.ok(runCall.includes('nginx:alpine'));
  assert.match(await readFile(join(dir, name, 'default.conf'), 'utf8'), /listen 80;/);
});

test('existing container: no docker run', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-'));
  const f = fake([name]);
  const a = new SiteContainerAdapter({ run: f.run, sitesDir: dir, env: { EDGEKIT_NETWORK: 'edge-test' } });
  await a.ensureContainer(name, spec);
  assert.equal(f.calls.some((c) => c[0] === 'run'), false);
});

test('unset EDGEKIT_NETWORK fails naming it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-'));
  const f = fake();
  const a = new SiteContainerAdapter({ run: f.run, sitesDir: dir, env: {} });
  await assert.rejects(() => Promise.resolve(a.ensureContainer(name, spec)), /EDGEKIT_NETWORK/);
  assert.equal(f.calls.length, 0);
});

test('copyDist replaces served files with dist contents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'site-'));
  const dist = await mkdtemp(join(tmpdir(), 'dist-'));
  await mkdir(join(dist, 'assets'));
  await writeFile(join(dist, 'index.html'), 'hi');
  await writeFile(join(dist, 'assets', 'a.js'), 'x');
  const f = fake();
  const a = new SiteContainerAdapter({ run: f.run, sitesDir: dir, env: { EDGEKIT_NETWORK: 'n' } });
  await mkdir(join(dir, name, 'html'), { recursive: true });
  await writeFile(join(dir, name, 'html', 'stale.txt'), 'old');
  await a.copyDist(name, dist);
  assert.deepEqual((await readdir(join(dir, name, 'html'))).sort(), (await readdir(dist)).sort());
});

test('removeContainer removes only the named container', async () => {
  const f = fake();
  const a = new SiteContainerAdapter({ run: f.run, sitesDir: tmpdir(), env: {} });
  await a.removeContainer(name);
  assert.deepEqual(f.calls, [['rm', '-f', name]]);
});
