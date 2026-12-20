import * as http from 'node:http';
import * as crypto from 'node:crypto';
import process from 'node:process';
import { routeAllowed } from '../domain/routeAccess.ts';
import type { AccessPolicy } from '../domain/routeAccess.ts';
import { FileAccessPolicy } from '../adapters/fileAccessPolicy.ts';

export interface JwksKey {
  kid: string;
  kty: string;
  n: string;
  e: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

export interface Jwks {
  keys: JwksKey[];
}

export type JwksFetcher = (teamDomain: string) => Promise<Jwks>;

export async function defaultJwksFetcher(teamDomain: string): Promise<Jwks> {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch JWKS: HTTP ${res.status} ${res.statusText}`);
  }
  const body = (await res.json()) as Jwks;
  if (!body || !Array.isArray(body.keys)) {
    throw new Error('Invalid JWKS response: missing keys array');
  }
  return body;
}

const DEFAULT_JWKS_TTL_MS = 60 * 60 * 1000;

/**
 * Caches JWKS keys by kid. Refetches once on a TTL expiry or on an unknown
 * kid, so key rotation on the Cloudflare side does not require a restart.
 */
export class JwksCache {
  private readonly fetcher: JwksFetcher;
  private readonly teamDomain: string;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private keysById: Map<string, JwksKey> = new Map();
  private fetchedAtMs = -Infinity;
  private pending: Promise<void> | null = null;

  constructor(params: { fetcher: JwksFetcher; teamDomain: string; ttlMs?: number; now?: () => number }) {
    this.fetcher = params.fetcher;
    this.teamDomain = params.teamDomain;
    this.ttlMs = params.ttlMs ?? DEFAULT_JWKS_TTL_MS;
    this.now = params.now ?? Date.now;
  }

  private isFresh(): boolean {
    return this.now() - this.fetchedAtMs < this.ttlMs;
  }

  private async refresh(): Promise<void> {
    if (!this.pending) {
      this.pending = this.doRefresh();
    }
    try {
      await this.pending;
    } finally {
      this.pending = null;
    }
  }

  private async doRefresh(): Promise<void> {
    const jwks = await this.fetcher(this.teamDomain);
    const nextKeys = new Map<string, JwksKey>();
    for (const key of jwks.keys) {
      if (key && typeof key.kid === 'string') {
        nextKeys.set(key.kid, key);
      }
    }
    this.keysById = nextKeys;
    this.fetchedAtMs = this.now();
  }

  async getKey(kid: string): Promise<JwksKey | undefined> {
    if (!this.isFresh()) {
      await this.refresh();
    }
    let key = this.keysById.get(kid);
    if (!key) {
      await this.refresh();
      key = this.keysById.get(kid);
    }
    return key;
  }
}

interface ParsedJwt {
  header: { alg?: string; kid?: string };
  payload: { aud?: string | string[]; exp?: number; [key: string]: unknown };
  signingInput: string;
  signature: Buffer;
}

function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }
  const [headerB64, payloadB64, signatureB64] = parts;
  try {
    const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    const signature = Buffer.from(signatureB64, 'base64url');
    return { header, payload, signingInput: `${headerB64}.${payloadB64}`, signature };
  } catch {
    return null;
  }
}

export interface VerifyOptions {
  aud: string | string[];
  jwks: JwksCache;
  now?: () => number;
}

export function parseAudiences(aud?: string | string[]): string[] {
  if (!aud) {
    return [];
  }
  const rawList = Array.isArray(aud) ? aud : aud.split(',');
  return rawList.map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

export async function verifyAccessJwt(token: string, opts: VerifyOptions): Promise<boolean> {
  return (await verifyAccessJwtClaims(token, opts)) !== null;
}

/** Same checks as verifyAccessJwt; returns the verified claims, or null when any check fails. */
export async function verifyAccessJwtClaims(
  token: string,
  opts: VerifyOptions
): Promise<Record<string, unknown> | null> {
  const parsed = parseJwt(token);
  if (!parsed) {
    return null;
  }
  const { header, payload, signingInput, signature } = parsed;

  if (header.alg !== 'RS256' || !header.kid) {
    return null;
  }

  const jwk = await opts.jwks.getKey(header.kid);
  if (!jwk) {
    return null;
  }

  let publicKey: crypto.KeyObject;
  try {
    publicKey = crypto.createPublicKey({ key: jwk as unknown as crypto.JsonWebKey, format: 'jwk' });
  } catch {
    return null;
  }

  let signatureValid: boolean;
  try {
    signatureValid = crypto.verify('RSA-SHA256', Buffer.from(signingInput), publicKey, signature);
  } catch {
    return null;
  }
  if (!signatureValid) {
    return null;
  }

  const nowSeconds = Math.floor((opts.now ? opts.now() : Date.now()) / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
    return null;
  }

  const configuredAudiences = parseAudiences(opts.aud);
  if (configuredAudiences.length === 0) {
    return null;
  }

  const tokenAudiences = Array.isArray(payload.aud)
    ? payload.aud.map(String)
    : typeof payload.aud === 'string'
    ? [payload.aud]
    : [];

  const hasMatchingAud = configuredAudiences.some((configuredAud) => tokenAudiences.includes(configuredAud));
  if (!hasMatchingAud) {
    return null;
  }

  return payload;
}

export interface CreateVerifierServerOptions {
  teamDomain: string;
  aud: string | string[];
  jwksFetcher?: JwksFetcher;
  jwksTtlMs?: number;
  now?: () => number;
  /** Per-route ACL policy reader for /acl/<route>. */
  accessPolicy?: AccessPolicy;
  /** Enables /acl/<route> checks. Default: EDGEKIT_ROUTE_ACL env flag (off when unset). */
  routeAcl?: boolean;
}

export function isRouteAclFlagOn(env: NodeJS.ProcessEnv): boolean {
  const v = (env['EDGEKIT_ROUTE_ACL'] ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on' || v === 'yes';
}

export function createVerifierServer(opts: CreateVerifierServerOptions): http.Server {
  const configuredAudiences = parseAudiences(opts.aud);
  if (configuredAudiences.length === 0) {
    throw new Error('CF_ACCESS_AUD must contain at least one valid audience');
  }

  const jwks = new JwksCache({
    fetcher: opts.jwksFetcher ?? defaultJwksFetcher,
    teamDomain: opts.teamDomain,
    ttlMs: opts.jwksTtlMs,
    now: opts.now,
  });

  const routeAcl = opts.routeAcl ?? isRouteAclFlagOn(process.env);

  return http.createServer((req, res) => {
    handleRequest(req, res, {
      aud: configuredAudiences,
      jwks,
      now: opts.now,
      routeAcl,
      accessPolicy: opts.accessPolicy,
    }).catch(() => {
      if (!res.headersSent) {
        reply(res, 401);
      } else {
        res.end();
      }
    });
  });
}

const REASONS: Record<number, string> = { 200: 'ok', 401: 'unauthorized', 404: 'not found' };
const ROUTE_ID_RE = /^[a-z0-9-]+--[a-z0-9-]+$/;

function replyForbidden(res: http.ServerResponse): void {
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Access denied</title></head>' +
    '<body><h1>Access denied</h1><p>Your account is not allowed to open this page.</p></body></html>';
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

// Every response carries a Content-Type (default text/plain). Traefik forwards a non-2xx verifier answer to the
// browser as is; without a type, and with nosniff set, the browser saves the body as a file instead of showing it.
function reply(res: http.ServerResponse, status: number): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(REASONS[status] ?? 'error');
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: {
    aud: string | string[];
    jwks: JwksCache;
    now?: () => number;
    routeAcl: boolean;
    accessPolicy?: AccessPolicy;
  }
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname.startsWith('/acl/')) {
    await handleAcl(req, res, url.pathname.slice('/acl/'.length), opts);
    return;
  }
  if (req.method !== 'GET' || url.pathname !== '/verify') {
    reply(res, 404);
    return;
  }

  const token = req.headers['cf-access-jwt-assertion'];
  if (typeof token !== 'string' || token.length === 0) {
    reply(res, 401);
    return;
  }

  const valid = await verifyAccessJwt(token, { aud: opts.aud, jwks: opts.jwks, now: opts.now });
  reply(res, valid ? 200 : 401);
}

async function handleAcl(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawRoute: string,
  opts: { aud: string | string[]; jwks: JwksCache; now?: () => number; routeAcl: boolean; accessPolicy?: AccessPolicy }
): Promise<void> {
  const token = req.headers['cf-access-jwt-assertion'];
  const verifyOpts = { aud: opts.aud, jwks: opts.jwks, now: opts.now };
  if (!opts.routeAcl) {
    // Flag off: answer exactly like /verify.
    if (typeof token !== 'string' || token.length === 0) {
      reply(res, 401);
      return;
    }
    reply(res, (await verifyAccessJwt(token, verifyOpts)) ? 200 : 401);
    return;
  }
  let route: string;
  try {
    route = decodeURIComponent(rawRoute);
  } catch {
    reply(res, 404);
    return;
  }
  if (!ROUTE_ID_RE.test(route)) {
    reply(res, 404);
    return;
  }
  if (typeof token !== 'string' || token.length === 0) {
    reply(res, 401);
    return;
  }
  const claims = await verifyAccessJwtClaims(token, verifyOpts);
  if (!claims) {
    reply(res, 401);
    return;
  }
  const identity = {
    email: typeof claims.email === 'string' ? claims.email : undefined,
    common_name: typeof claims.common_name === 'string' ? claims.common_name : undefined,
  };
  const access = opts.accessPolicy ? await opts.accessPolicy.read() : null;
  if (access && routeAllowed(access, identity, route)) {
    reply(res, 200);
    return;
  }
  replyForbidden(res);
}

function isMainModule(): boolean {
  return process.argv[1] !== undefined && import.meta.url === `file://${process.argv[1]}`;
}

if (isMainModule()) {
  const teamDomain = process.env.CF_ACCESS_TEAM_DOMAIN;
  const aud = process.env.CF_ACCESS_AUD;
  const configuredAudiences = parseAudiences(aud);
  if (!teamDomain || configuredAudiences.length === 0) {
    process.stderr.write('CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD must both be set\n');
    process.exit(1);
  }

  const server = createVerifierServer({
    teamDomain,
    aud: configuredAudiences,
    accessPolicy: new FileAccessPolicy('/app/access/access.json'),
  });
  server.listen(9000, () => {
    process.stdout.write('access-verifier listening on :9000\n');
  });
}
