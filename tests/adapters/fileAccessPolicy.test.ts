import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileAccessPolicy } from '../../src/adapters/fileAccessPolicy.ts';

const good = (role: string): string =>
  JSON.stringify({
    people: { 'a@example.com': [role] },
    services: {},
    routeAccess: { '*': ['role:' + role] },
  });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'access-policy-'));
  const file = join(dir, 'access.json');
  let clock = 1_000_000;
  const logs: string[] = [];
  const policy = new FileAccessPolicy(file, { now: () => clock, log: (l) => logs.push(l) });
  return { dir, file, policy, logs, tick: (ms: number) => (clock += ms) };
}

test('missing file at start: no policy, logs per reload attempt', () => {
  const { dir, policy, logs, tick } = setup();
  try {
    assert.equal(policy.read(), null);
    assert.equal(logs.length, 1);
    assert.equal(policy.read(), null);
    assert.equal(logs.length, 1, 'no recheck inside the interval');
    tick(1000);
    assert.equal(policy.read(), null);
    assert.equal(logs.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid JSON at start: no policy', () => {
  const { dir, file, policy, logs } = setup();
  try {
    writeFileSync(file, '{nope');
    assert.equal(policy.read(), null);
    assert.equal(logs.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('good load, then broken rewrite keeps last good copy', () => {
  const { dir, file, policy, logs, tick } = setup();
  try {
    writeFileSync(file, good('staff'));
    assert.deepEqual(policy.read()?.people['a@example.com'], ['staff']);
    tick(1000);
    writeFileSync(file, '{ broken json, much longer than before');
    assert.deepEqual(policy.read()?.people['a@example.com'], ['staff']);
    assert.equal(logs.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('atomic rename replacement is picked up after the interval', () => {
  const { dir, file, policy, tick } = setup();
  try {
    writeFileSync(file, good('staff'));
    assert.deepEqual(policy.read()?.people['a@example.com'], ['staff']);
    const tmp = join(dir, 'access.json.tmp');
    writeFileSync(tmp, good('crew'));
    renameSync(tmp, file);
    assert.deepEqual(policy.read()?.people['a@example.com'], ['staff'], 'inside interval: cached');
    tick(1000);
    assert.deepEqual(policy.read()?.people['a@example.com'], ['crew']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
