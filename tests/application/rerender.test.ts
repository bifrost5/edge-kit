import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import type { RouteSpec, Policy } from '../../src/domain/routeSpec.ts';
import type { RouteStorePort, QuotaStatePort } from '../../src/domain/ports.ts';
import { RouteManager } from '../../src/application/routeManager.ts';
import { TraefikFileRenderer } from '../../src/adapters/traefikRenderer.ts';

const spec: RouteSpec = {
  id: 'alpha--web',
  owner: 'alpha',
  host: 'sites.example.com',
  pathPrefix: '/p/alpha--web/',
  target: 'http://10.0.0.5:8080',
  access: 'public',
  stripPrefix: true,
} as RouteSpec;

const policy: Policy = {
  allowedHosts: ['sites.example.com'],
  ownerCidrs: { alpha: ['10.0.0.0/8'] },
  publicOwners: ['alpha'],
};

function makeStore(routes: RouteSpec[]): RouteStorePort {
  return {
    put: () => {},
    get: (id: string) => routes.find(r => r.id === id) ?? null,
    list: () => routes,
    delete: () => true,
  } as RouteStorePort;
}

const quota: QuotaStatePort = { recordRegistration: () => {}, countInWindow: () => 0 };

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rerender-'));
  const renderer = new TraefikFileRenderer(dir);
  const mgr = new RouteManager({
    store: makeStore([spec]),
    renderer,
    quota,
    clock: { now: () => 1000 },
    policy,
  });
  return { dir, renderer, mgr, file: path.join(dir, `${spec.id}.yml`) };
}

test('rerender rewrites a managed file whose content changed', async () => {
  const { dir, renderer, mgr, file } = await setup();
  try {
    await renderer.write(spec);
    const fresh = await fs.readFile(file, 'utf8');
    await fs.writeFile(file, '# managed-by: edgekit\nhttp: {}\n');
    const res = await mgr.reconcile({ rerender: true });
    assert.deepEqual(res.rewritten, [spec.id]);
    assert.equal(await fs.readFile(file, 'utf8'), fresh);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rerender leaves an unchanged file alone', async () => {
  const { dir, renderer, mgr, file } = await setup();
  try {
    await renderer.write(spec);
    const old = new Date(2020, 0, 1);
    await fs.utimes(file, old, old);
    const res = await mgr.reconcile({ rerender: true });
    assert.deepEqual(res.rewritten, []);
    assert.equal((await fs.stat(file)).mtimeMs, old.getTime());
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('default reconcile does not rewrite changed files', async () => {
  const { dir, renderer, mgr, file } = await setup();
  try {
    await renderer.write(spec);
    const stale = '# managed-by: edgekit\nhttp: {}\n';
    await fs.writeFile(file, stale);
    const res = await mgr.reconcile();
    assert.equal(res.rewritten, undefined);
    assert.equal(await fs.readFile(file, 'utf8'), stale);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rerender never touches an unmanaged file', async () => {
  const { dir, mgr } = await setup();
  try {
    const other = path.join(dir, 'custom.yml');
    await fs.writeFile(other, 'http: {}\n');
    const res = await mgr.reconcile({ rerender: true });
    assert.deepEqual(res.removed, []);
    assert.equal(await fs.readFile(other, 'utf8'), 'http: {}\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rerender refuses a route whose file is unmanaged', async () => {
  const { dir, renderer } = await setup();
  try {
    const file = path.join(dir, `${spec.id}.yml`);
    await fs.writeFile(file, 'http: {}\n');
    await assert.rejects(() => renderer.rewriteIfChanged(spec), /unmanaged/);
    assert.equal(await fs.readFile(file, 'utf8'), 'http: {}\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
