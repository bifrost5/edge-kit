import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudflareAccessAdapter } from '../../src/adapters/cloudflareAccess.ts';
import type { AccessPolicy } from '../../src/domain/ports.ts';
import { envelope, liveApp } from '../fixtures/cloudflareAccessApi.ts';

const HOST = 'apps.example.com/p/lander--byoa-mcp';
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

async function run(apps: unknown[], appType?: 'ssh') {
  const { f, calls } = stub(apps);
  await new CloudflareAccessAdapter({ fetch: f, accountId: 'acc', token: 'tok-secret' })
    .ensure(HOST, 'BYOA MCP', NEXT, { dryRun: false, appType });
  return calls;
}

test('update of a live ssh app with no caller type keeps ssh', async () => {
  const calls = await run([liveApp({ type: 'ssh' })]);
  assert.equal(calls.find((c) => c.method === 'PUT')!.body.type, 'ssh');
});

test('update of a live self_hosted app with no caller type keeps self_hosted', async () => {
  const calls = await run([liveApp()]);
  assert.equal(calls.find((c) => c.method === 'PUT')!.body.type, 'self_hosted');
});

test('caller type ssh on a live self_hosted app sends ssh', async () => {
  const calls = await run([liveApp()], 'ssh');
  assert.equal(calls.find((c) => c.method === 'PUT')!.body.type, 'ssh');
});

test('update of a live app without a type falls back to self_hosted', async () => {
  const calls = await run([liveApp({ type: undefined })]);
  assert.equal(calls.find((c) => c.method === 'PUT')!.body.type, 'self_hosted');
});

test('create with no type sends self_hosted', async () => {
  const calls = await run([]);
  assert.equal(calls.find((c) => c.method === 'POST')!.body.type, 'self_hosted');
});
