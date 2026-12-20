import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAccessFile, routeAllowed, type AccessFile } from '../../src/domain/routeAccess.ts';

const raw = {
  people: {
    'boss@example.com': ['owner'],
    'dev@example.com': ['dev'],
    'guest@example.example': [],
  },
  services: { 'ci-token.example': ['dev'], 'plain-token.example': [] },
  routeAccess: {
    'alice--blog': ['role:dev', 'listed@example.com'],
    'alice--svc': ['plain-token-not-listed@example.com'],
    '*': ['role:ops'],
  },
};

function load(r: unknown = raw): AccessFile {
  const p = parseAccessFile(r);
  assert.ok(p.ok);
  return p.access;
}

test('owner passes every route, even with no entry', () => {
  const a = load();
  assert.equal(routeAllowed(a, { email: 'boss@example.com' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { email: 'boss@example.com' }, 'zed--unknown'), true);
});

test('role match allows only that route', () => {
  const a = load();
  assert.equal(routeAllowed(a, { email: 'dev@example.com' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { email: 'dev@example.com' }, 'alice--svc'), false);
});

test('email match', () => {
  const a = load();
  assert.equal(routeAllowed(a, { email: 'listed@example.com' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { email: 'other@example.com' }, 'alice--blog'), false);
});

test('service common_name role match', () => {
  const a = load();
  assert.equal(routeAllowed(a, { common_name: 'ci-token.example' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { common_name: 'plain-token.example' }, 'alice--blog'), false);
  assert.equal(routeAllowed(a, { common_name: 'unknown.example' }, 'alice--blog'), false);
});

test('* fallback applies to routes with no entry', () => {
  const a = load({ ...raw, people: { ...raw.people, 'ops@example.com': ['ops'] } });
  assert.equal(routeAllowed(a, { email: 'ops@example.com' }, 'zed--other'), true);
  assert.equal(routeAllowed(a, { email: 'dev@example.com' }, 'zed--other'), false);
});

test('unknown route with no * denies', () => {
  const a = load({ ...raw, routeAccess: { 'alice--blog': ['role:dev'] } });
  assert.equal(routeAllowed(a, { email: 'dev@example.com' }, 'zed--other'), false);
});

test('email case is ignored', () => {
  const a = load();
  assert.equal(routeAllowed(a, { email: 'DEV@Example.COM' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { email: 'Listed@EXAMPLE.com' }, 'alice--blog'), true);
  assert.equal(routeAllowed(a, { email: 'BOSS@example.com' }, 'zed--x'), true);
});

test('identity with neither email nor common_name denies', () => {
  const a = load();
  assert.equal(routeAllowed(a, {}, 'alice--blog'), false);
  assert.equal(routeAllowed(a, { email: '', common_name: '' }, 'alice--blog'), false);
});

test('bad file shape is refused as a whole', () => {
  const bad: unknown[] = [
    { ...raw, extra: {} },
    { ...raw, people: { 'a@example.com': 'owner' } },
    { ...raw, people: { 'a@example.com': [1] } },
    { ...raw, routeAccess: { 'alice--blog': ['not-an-email'] } },
    { ...raw, services: [] },
    [],
    null,
    'not json',
  ];
  for (const b of bad) assert.equal(parseAccessFile(b).ok, false, JSON.stringify(b));
});

test('JSON string input parses', () => {
  assert.equal(parseAccessFile(JSON.stringify(raw)).ok, true);
});
