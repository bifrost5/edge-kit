import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { createVerifierServer, type Jwks } from '../../src/verifier/server.ts';
import type { AccessFile, AccessPolicy } from '../../src/domain/routeAccess.ts';

const AUD = 'test-aud-0123456789';
const KID = 'k1';
const NOW = Date.UTC(2026, 0, 1);
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwks: Jwks = { keys: [{ ...(publicKey.export({ format: 'jwk' }) as object), kid: KID } as Jwks['keys'][number]] };

function sign(payload: Record<string, unknown>, key: crypto.KeyObject = privateKey): string {
  const b = (x: string | Buffer) => Buffer.from(x).toString('base64url');
  const input = `${b(JSON.stringify({ alg: 'RS256', kid: KID }))}.${b(JSON.stringify(payload))}`;
  return `${input}.${b(crypto.sign('RSA-SHA256', Buffer.from(input), key))}`;
}
const claims = (extra: Record<string, unknown>) => ({ aud: [AUD], exp: Math.floor(NOW / 1000) + 600, ...extra });

const ACCESS: AccessFile = {
  people: { 'bob@example.com': ['family'] },
  services: {},
  routeAccess: { 'x--y': ['alice@example.com'], 'other--route': ['role:family'] },
};

async function run(
  opts: { routeAcl: boolean; policy: AccessFile | null },
  fn: (get: (path: string, jwt?: string) => Promise<{ status: number; type: string | null; cache: string | null; body: string }>) => Promise<void>
): Promise<void> {
  const accessPolicy: AccessPolicy = { read: () => opts.policy };
  const server = createVerifierServer({
    teamDomain: 't.example.com',
    aud: AUD,
    jwksFetcher: async () => jwks,
    now: () => NOW,
    accessPolicy,
    routeAcl: opts.routeAcl,
  });
  await new Promise<void>((r) => server.listen(0, r));
  const port = (server.address() as AddressInfo).port;
  const get = async (path: string, jwt?: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, jwt ? { headers: { 'cf-access-jwt-assertion': jwt } } : {});
    return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), body: await res.text() };
  };
  try {
    await fn(get);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test('flag off: /acl/x--y answers like /verify', async () => {
  await run({ routeAcl: false, policy: null }, async (get) => {
    const good = sign(claims({ email: 'nobody@example.com' }));
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const bad = sign(claims({}), other);
    for (const jwt of [good, bad, undefined]) {
      const v = await get('/verify', jwt);
      const a = await get('/acl/x--y', jwt);
      assert.equal(a.status, v.status);
      assert.equal(a.type, v.type);
    }
    assert.equal((await get('/acl/x--y', good)).status, 200);
    assert.equal((await get('/acl/x--y', bad)).status, 401);
  });
});

test('flag on: listed email 200 (case-insensitive)', async () => {
  await run({ routeAcl: true, policy: ACCESS }, async (get) => {
    assert.equal((await get('/acl/x--y', sign(claims({ email: 'Alice@Example.com' })))).status, 200);
  });
});

test('flag on: unlisted email gets 403 html naming no other routes or emails', async () => {
  await run({ routeAcl: true, policy: ACCESS }, async (get) => {
    const r = await get('/acl/x--y', sign(claims({ email: 'eve@example.com' })));
    assert.equal(r.status, 403);
    assert.equal(r.type, 'text/html; charset=utf-8');
    assert.equal(r.cache, 'no-store');
    assert.doesNotMatch(r.body, /other--route|alice@|eve@|bob@/);
  });
});

test('flag on: missing JWT 401 text/plain, invalid JWT 401', async () => {
  await run({ routeAcl: true, policy: ACCESS }, async (get) => {
    const r = await get('/acl/x--y');
    assert.equal(r.status, 401);
    assert.match(r.type ?? '', /^text\/plain/);
    assert.equal((await get('/acl/x--y', 'junk')).status, 401);
  });
});

test('flag on: bad route id 404', async () => {
  await run({ routeAcl: true, policy: ACCESS }, async (get) => {
    const jwt = sign(claims({ email: 'alice@example.com' }));
    assert.equal((await get('/acl/Bad_Route', jwt)).status, 404);
    assert.equal((await get('/acl/nodash', jwt)).status, 404);
  });
});

test('flag on: no identity claim denied; no policy loaded gives 403', async () => {
  await run({ routeAcl: true, policy: ACCESS }, async (get) => {
    assert.equal((await get('/acl/x--y', sign(claims({})))).status, 403);
  });
  await run({ routeAcl: true, policy: null }, async (get) => {
    assert.equal((await get('/acl/x--y', sign(claims({ email: 'alice@example.com' })))).status, 403);
  });
});
