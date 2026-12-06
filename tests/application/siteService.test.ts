import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSite,
  deploySite,
  removeSite,
  type SitePorts,
  type SiteRecord,
} from '../../src/application/siteService.ts';
import type { SiteSpec } from '../../src/domain/site.ts';

function fakes(pre: { alias?: boolean } = {}) {
  const calls: string[] = [];
  const aliases = new Set<string>(pre.alias ? ['acme:acme-docs'] : []);
  const containers = new Set<string>();
  const routes = new Set<string>();
  const records = new Map<string, SiteRecord>();
  const ports: SitePorts = {
    policy: {
      addAliasTarget: (o, a) => { calls.push('addAlias'); aliases.add(`${o}:${a}`); },
      removeAliasTarget: (o, a) => { calls.push('removeAlias'); aliases.delete(`${o}:${a}`); },
    },
    container: {
      ensureContainer: (c) => { calls.push('ensureContainer'); containers.add(c); },
      removeContainer: (c) => { calls.push('removeContainer'); containers.delete(c); },
      copyDist: () => { calls.push('copyDist'); },
    },
    route: {
      registerRoute: (s) => { calls.push('registerRoute'); routes.add(`${s.owner}/${s.name}`); },
      unregisterRoute: (o, n) => { calls.push('unregisterRoute'); routes.delete(`${o}/${n}`); },
    },
    store: {
      get: (o, n) => records.get(`${o}/${n}`),
      put: (r) => { records.set(`${r.owner}/${r.name}`, r); },
      delete: (o, n) => { records.delete(`${o}/${n}`); },
    },
    probe: {
      containerExists: (c) => containers.has(c),
      aliasExists: (o, a) => aliases.has(`${o}:${a}`),
      routeExists: (o, n) => routes.has(`${o}/${n}`),
    },
  };
  return { ports, calls, aliases, containers, routes };
}

const spec: SiteSpec = { owner: 'acme', name: 'docs', dist: './dist' };

test('createSite twice adds no container, alias or route the second time', async () => {
  const f = fakes();
  const first = await createSite(spec, f.ports);
  assert.deepEqual(first, { containerCreated: true, aliasAdded: true, routeRegistered: true, distCopied: true });
  f.calls.length = 0;
  const second = await createSite(spec, f.ports);
  assert.equal(second.containerCreated, false);
  assert.equal(second.aliasAdded, false);
  assert.equal(second.routeRegistered, false);
  assert.deepEqual(f.calls.filter((c) => c !== 'copyDist'), []);
});

test('createSite rejects an invalid spec naming the field', async () => {
  const f = fakes();
  await assert.rejects(createSite({ ...spec, owner: '' }, f.ports), /owner/);
  assert.deepEqual(f.calls, []);
});

test('removeSite undoes what create made, in reverse order', async () => {
  const f = fakes();
  await createSite(spec, f.ports);
  f.calls.length = 0;
  await removeSite(spec, f.ports);
  assert.deepEqual(f.calls, ['unregisterRoute', 'removeAlias', 'removeContainer']);
  assert.equal(f.aliases.size, 0);
});

test('removeSite leaves an alias that existed before create', async () => {
  const f = fakes({ alias: true });
  const result = await createSite(spec, f.ports);
  assert.equal(result.aliasAdded, false);
  await removeSite(spec, f.ports);
  assert.equal(f.aliases.has('acme:acme-docs'), true);
  assert.equal(f.calls.includes('removeAlias'), false);
});

test('deploySite for a never-created site fails naming the site', async () => {
  const f = fakes();
  await assert.rejects(deploySite(spec, f.ports), /acme\/docs/);
  assert.equal(f.calls.includes('copyDist'), false);
});

test('deploySite only copies the dist for a created site', async () => {
  const f = fakes();
  await createSite(spec, f.ports);
  f.calls.length = 0;
  await deploySite(spec, f.ports);
  assert.deepEqual(f.calls, ['copyDist']);
});

test('removeSite leaves the dist directory on disk', async () => {
  const dist = mkdtempSync(join(tmpdir(), 'site-dist-'));
  writeFileSync(join(dist, 'index.html'), 'hi');
  const f = fakes();
  const s = { ...spec, dist };
  await createSite(s, f.ports);
  await removeSite(s, f.ports);
  assert.equal(existsSync(join(dist, 'index.html')), true);
});
