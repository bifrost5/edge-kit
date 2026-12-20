export interface AccessFile {
  people: Record<string, string[]>;
  services: Record<string, string[]>;
  routeAccess: Record<string, string[]>;
}

export interface AccessIdentity {
  email?: string;
  common_name?: string;
}

export type AccessParseResult =
  | { ok: true; access: AccessFile }
  | { ok: false; error: string };

/** Port: returns the current access file, or null when none is available. */
export interface AccessPolicy {
  read(): Promise<AccessFile | null> | AccessFile | null;
}

const KEYS = ['people', 'services', 'routeAccess'];
const OWNER = 'owner';
const EMAIL_RE = /^[^\s@:]+@[^\s@:]+$/;
const ROLE_RE = /^role:[^\s:]+$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function section(
  name: string,
  v: unknown,
  checkKey: (k: string) => boolean,
  checkEntry: (e: string) => boolean,
  lowerKeys: boolean,
): Record<string, string[]> | string {
  if (v === undefined) return {};
  if (!isRecord(v)) return `${name}: must be an object`;
  const out: Record<string, string[]> = Object.create(null);
  for (const [k, list] of Object.entries(v)) {
    if (!checkKey(k)) return `${name}: bad key ${JSON.stringify(k)}`;
    if (!Array.isArray(list)) return `${name}.${k}: must be an array`;
    const items: string[] = [];
    for (const e of list) {
      if (typeof e !== 'string' || !checkEntry(e)) return `${name}.${k}: bad entry`;
      items.push(e);
    }
    out[lowerKeys ? k.toLowerCase() : k] = items;
  }
  return out;
}

const isRoleName = (e: string): boolean => /^[^\s:]+$/.test(e);

export function parseAccessFile(raw: unknown): AccessParseResult {
  let data: unknown = raw;
  if (typeof raw === 'string') {
    try {
      data = JSON.parse(raw);
    } catch {
      return { ok: false, error: 'not valid JSON' };
    }
  }
  if (!isRecord(data)) return { ok: false, error: 'access file must be an object' };
  for (const k of Object.keys(data)) {
    if (!KEYS.includes(k)) return { ok: false, error: `unknown key ${JSON.stringify(k)}` };
  }
  const people = section('people', data.people, (k) => EMAIL_RE.test(k) && k === k.toLowerCase(), isRoleName, false);
  if (typeof people === 'string') return { ok: false, error: people };
  const services = section('services', data.services, (k) => k.length > 0, isRoleName, false);
  if (typeof services === 'string') return { ok: false, error: services };
  const routeAccess = section(
    'routeAccess',
    data.routeAccess,
    (k) => k === '*' || /^[^\s/]+$/.test(k),
    (e) => ROLE_RE.test(e) || EMAIL_RE.test(e),
    false,
  );
  if (typeof routeAccess === 'string') return { ok: false, error: routeAccess };
  return { ok: true, access: { people, services, routeAccess } };
}

export function routeAllowed(access: AccessFile, identity: AccessIdentity, route: string): boolean {
  const email = typeof identity.email === 'string' && identity.email !== '' ? identity.email.toLowerCase() : undefined;
  const cn = typeof identity.common_name === 'string' && identity.common_name !== '' ? identity.common_name : undefined;
  let roles: string[];
  if (email !== undefined) {
    roles = Object.hasOwn(access.people, email) ? access.people[email] : [];
    if (roles.includes(OWNER)) return true;
  } else if (cn !== undefined) {
    roles = Object.hasOwn(access.services, cn) ? access.services[cn] : [];
  } else {
    return false;
  }
  const ra = access.routeAccess;
  const list = Object.hasOwn(ra, route) ? ra[route] : Object.hasOwn(ra, '*') ? ra['*'] : undefined;
  if (list === undefined) return false;
  for (const entry of list) {
    if (entry.startsWith('role:')) {
      if (roles.includes(entry.slice(5))) return true;
    } else if (email !== undefined && entry.toLowerCase() === email) {
      return true;
    }
  }
  return false;
}
