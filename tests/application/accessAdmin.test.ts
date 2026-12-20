import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addPerson, removePerson, setRoute } from '../../src/application/accessAdmin.ts';

function setup(initial?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'access-admin-'));
  const paths = { accessFile: join(dir, 'access.json'), backupDir: join(dir, 'BACKUPS') };
  if (initial !== undefined) writeFileSync(paths.accessFile, initial);
  const backups = (): string[] => {
    try {
      return readdirSync(paths.backupDir);
    } catch {
      return [];
    }
  };
  return { dir, paths, backups, read: () => readFileSync(paths.accessFile, 'utf8') };
}

const SEED = JSON.stringify({ people: { 'a@example.com': ['owner'] }, services: {}, routeAccess: {} });

test('add-person lowercases email and is idempotent', () => {
  const s = setup(SEED);
  try {
    const r1 = addPerson(s.paths, 'Bob@Example.com', ['staff']);
    assert.equal(r1.ok && r1.changed, true);
    const after = s.read();
    assert.deepEqual(JSON.parse(after).people['bob@example.com'], ['staff']);
    const r2 = addPerson(s.paths, 'Bob@Example.com', ['staff']);
    assert.deepEqual(r2, { ok: true, changed: false });
    assert.equal(s.read(), after);
    assert.equal(s.backups().length, 1);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('remove-person is idempotent', () => {
  const s = setup(SEED);
  try {
    assert.equal(removePerson(s.paths, 'A@example.com').ok, true);
    const after = s.read();
    assert.deepEqual(JSON.parse(after).people, {});
    const r2 = removePerson(s.paths, 'a@example.com');
    assert.deepEqual(r2, { ok: true, changed: false });
    assert.equal(s.read(), after);
    assert.equal(s.backups().length, 1);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('set-route is idempotent and one backup per write', () => {
  const s = setup(SEED);
  try {
    setRoute(s.paths, 'docs', ['role:staff', 'C@Example.com']);
    assert.equal(s.backups().length, 1);
    setRoute(s.paths, 'docs', ['role:staff', 'c@example.com', 'role:staff']);
    const after = s.read();
    assert.deepEqual(JSON.parse(after).routeAccess.docs, ['role:staff', 'c@example.com']);
    assert.equal(s.backups().length, 1);
    setRoute(s.paths, 'docs', ['role:other']);
    assert.equal(s.backups().length, 2);
    assert.deepEqual(readdirSync(s.paths.backupDir).length, new Set(readdirSync(s.paths.backupDir)).size);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('invalid result is refused and file untouched', () => {
  const s = setup(SEED);
  try {
    const r = addPerson(s.paths, 'not-an-email', ['staff']);
    assert.equal(r.ok, false);
    const r2 = setRoute(s.paths, 'bad route', ['role:x']);
    assert.equal(r2.ok, false);
    const r3 = setRoute(s.paths, 'docs', ['nonsense']);
    assert.equal(r3.ok, false);
    assert.equal(s.read(), SEED);
    assert.equal(s.backups().length, 0);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});

test('missing file is created without backup', () => {
  const s = setup();
  try {
    const r = addPerson(s.paths, 'new@example.com', ['owner']);
    assert.equal(r.ok && r.changed, true);
    assert.equal(s.backups().length, 0);
    assert.deepEqual(JSON.parse(s.read()).people, { 'new@example.com': ['owner'] });
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
});
