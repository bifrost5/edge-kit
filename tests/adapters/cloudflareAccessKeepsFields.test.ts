import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareAccessAdapter } from '../../src/adapters/cloudflareAccess.ts';
import type { AccessPolicy } from '../../src/domain/ports.ts';
import { envelope, liveApp } from '../fixtures/cloudflareAccessApi.ts';

const HOST = 'apps.example.com/p/lander--byoa-mcp';
const POLICY: AccessPolicy = { decision: 'allow', include: [{ email: { email: 'operator@example.com' } }] };
const NEXT: AccessPolicy = { decision: 'allow', include: [{ email: { email: 'new@example.com' } }] };

interface Call { url: string; method: string; body?: any }

function stub(apps: unknown[]) {
  const calls: Call[] = [];
  const f = async (input: RequestInfo | URL, init?: RequestInit) => {
    const c: Call = { url: String(input), method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    return new Response(JSON.stringify(c.method === 'GET' ? envelope(apps) : envelope(liveApp())), { status: 200 });
  };
  return { f: f as unknown as typeof fetch, calls };
}
const adapter = (f: typeof fetch) => new CloudflareAccessAdapter({ fetch: f, accountId: 'acc', token: 'tok-secret' });

async function put(live: Record<string, unknown>, oauth?: unknown) {
  const { f, calls } = stub([live]);
  await adapter(f).ensure(HOST, 'BYOA MCP', NEXT, { dryRun: false, oauth });
  return calls.find((c) => c.method === 'PUT')!.body;
}

test('create sends allow_authenticate_via_warp true for self_hosted and ssh', async () => {
  for (const appType of [undefined, 'ssh'] as const) {
    const { f, calls } = stub([]);
    await adapter(f).ensure(HOST, 'n', POLICY, { dryRun: false, appType });
    const post = calls.find((c) => c.method === 'POST')!;
    assert.equal(post.body.allow_authenticate_via_warp, true);
    assert.equal(post.body.type, appType ?? 'self_hosted');
  }
});

test('update keeps live settings, unknown fields and sends the new policy', async () => {
  const body = await put(liveApp({
    allow_authenticate_via_warp: true, session_duration: '36h', app_launcher_visible: false,
    tags: ['t1'], brand_new_field: { a: 1 },
  }));
  assert.equal(body.allow_authenticate_via_warp, true);
  assert.equal(body.session_duration, '36h');
  assert.equal(body.app_launcher_visible, false);
  assert.deepEqual(body.tags, ['t1']);
  assert.deepEqual(body.brand_new_field, { a: 1 });
  assert.equal(body.auto_redirect_to_identity, false);
  assert.deepEqual(body.allowed_idps, []);
  assert.equal(body.policies[0].include[0].email.email, 'new@example.com');
  assert.equal(body.type, 'self_hosted');
  assert.equal(body.domain, HOST);
});

test('update sends warp false as live has it, and omits it when live lacks it', async () => {
  assert.equal((await put(liveApp({ allow_authenticate_via_warp: false }))).allow_authenticate_via_warp, false);
  assert.equal('allow_authenticate_via_warp' in (await put(liveApp())), false);
});

test('update keeps live oauth_configuration unless the caller gives one', async () => {
  const live = liveApp({ oauth_configuration: { enabled: true, id: 'live' } });
  assert.deepEqual((await put(live)).oauth_configuration, { enabled: true, id: 'live' });
  assert.deepEqual((await put(live, { enabled: true, id: 'caller' })).oauth_configuration, { enabled: true, id: 'caller' });
});

test('update drops server-set fields and self_hosted_domains when destinations exist', async () => {
  const body = await put(liveApp());
  for (const k of ['id', 'uid', 'aud', 'created_at', 'updated_at', 'self_hosted_domains']) assert.equal(k in body, false, k);
  assert.ok(Array.isArray(body.destinations));
  const old = await put(liveApp({ destinations: undefined }));
  assert.deepEqual(old.self_hosted_domains, [HOST]);
});

test('no change sends no PUT; dry run sends only GET', async () => {
  const same = stub([liveApp()]);
  const r = await adapter(same.f).ensure(HOST, 'BYOA MCP', POLICY, { dryRun: false });
  assert.equal(r.changed, false);
  assert.deepEqual(same.calls.filter((c) => c.method !== 'GET'), []);
  const dry = stub([liveApp()]);
  await adapter(dry.f).ensure(HOST, 'BYOA MCP', NEXT, { dryRun: true });
  const dry2 = stub([]);
  await adapter(dry2.f).ensure(HOST, 'BYOA MCP', NEXT, { dryRun: true });
  assert.deepEqual([...dry.calls, ...dry2.calls].filter((c) => c.method !== 'GET'), []);
});
