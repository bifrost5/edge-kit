import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { parseAccessFile } from '../domain/routeAccess.ts';
import type { AccessFile } from '../domain/routeAccess.ts';

export interface AccessAdminPaths {
  accessFile: string;
  backupDir: string;
}

export type AccessAdminResult =
  | { ok: true; changed: boolean; backup?: string }
  | { ok: false; error: string };

type Mutator = (access: AccessFile) => void;

let seq = 0;

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function dedupe(items: string[]): string[] {
  return [...new Set(items)];
}

function load(path: string): { ok: true; raw: string | null; data: AccessFile } | { ok: false; error: string } {
  if (!existsSync(path)) return { ok: true, raw: null, data: { people: {}, services: {}, routeAccess: {} } };
  const raw = readFileSync(path, 'utf8');
  const parsed = parseAccessFile(raw);
  if (!parsed.ok) return { ok: false, error: `existing access file invalid: ${parsed.error}` };
  return { ok: true, raw, data: parsed.access };
}

function apply(paths: AccessAdminPaths, mutate: Mutator): AccessAdminResult {
  let loaded;
  try {
    loaded = load(paths.accessFile);
  } catch (e) {
    return { ok: false, error: `cannot read access file: ${(e as Error).message}` };
  }
  if (!loaded.ok) return loaded;
  const next: AccessFile = {
    people: { ...loaded.data.people },
    services: { ...loaded.data.services },
    routeAccess: { ...loaded.data.routeAccess },
  };
  mutate(next);
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const check = parseAccessFile(text);
  if (!check.ok) return { ok: false, error: `refusing to write invalid access file: ${check.error}` };
  if (loaded.raw === text) return { ok: true, changed: false };
  try {
    let backup: string | undefined;
    if (loaded.raw !== null) {
      mkdirSync(paths.backupDir, { recursive: true });
      backup = join(paths.backupDir, `${basename(paths.accessFile)}.${Date.now()}.${process.pid}.${seq++}.bak`);
      copyFileSync(paths.accessFile, backup);
    }
    mkdirSync(dirname(paths.accessFile), { recursive: true });
    const tmp = `${paths.accessFile}.${process.pid}.${seq++}.tmp`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, paths.accessFile);
    return backup === undefined ? { ok: true, changed: true } : { ok: true, changed: true, backup };
  } catch (e) {
    return { ok: false, error: `write failed: ${(e as Error).message}` };
  }
}

export function addPerson(paths: AccessAdminPaths, email: string, roles: string[]): AccessAdminResult {
  const key = email.trim().toLowerCase();
  const list = dedupe(roles);
  return apply(paths, (a) => {
    if (Object.hasOwn(a.people, key) && sameList(a.people[key], list)) return;
    a.people[key] = list;
  });
}

export function removePerson(paths: AccessAdminPaths, email: string): AccessAdminResult {
  const key = email.trim().toLowerCase();
  return apply(paths, (a) => {
    delete a.people[key];
  });
}

export function setRoute(paths: AccessAdminPaths, routeId: string, allow: string[]): AccessAdminResult {
  const list = dedupe(allow.map((e) => (e.includes('@') ? e.toLowerCase() : e)));
  return apply(paths, (a) => {
    if (Object.hasOwn(a.routeAccess, routeId) && sameList(a.routeAccess[routeId], list)) return;
    a.routeAccess[routeId] = list;
  });
}
