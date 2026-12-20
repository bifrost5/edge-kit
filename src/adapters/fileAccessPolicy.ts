import { readFileSync, statSync } from 'node:fs';
import { parseAccessFile } from '../domain/routeAccess.ts';
import type { AccessFile, AccessPolicy } from '../domain/routeAccess.ts';

export interface FileAccessPolicyOptions {
  /** Minimum time between file checks. Default 1000 ms. */
  intervalMs?: number;
  /** Clock in ms, injectable for tests. */
  now?: () => number;
  /** Loud log sink, one line per call. Default: console.error. */
  log?: (line: string) => void;
}

/**
 * Reads the access file, checking it at most once per interval and keeping the
 * last good copy. Never loaded -> null (callers deny). Broken after a good
 * load -> last good copy stays in use. Atomic renames are seen because the
 * signature includes the inode as well as mtime and size.
 */
export class FileAccessPolicy implements AccessPolicy {
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private current: AccessFile | null = null;
  private lastCheck: number | null = null;
  private signature: string | null = null;

  private readonly path: string;

  constructor(path: string, options: FileAccessPolicyOptions = {}) {
    this.path = path;
    this.intervalMs = options.intervalMs ?? 1000;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.error(line));
  }

  read(): AccessFile | null {
    const t = this.now();
    if (this.lastCheck !== null && t - this.lastCheck < this.intervalMs && t >= this.lastCheck) {
      return this.current;
    }
    this.lastCheck = t;
    this.reload();
    return this.current;
  }

  private reload(): void {
    const kept = this.current ? 'keeping last good copy' : 'denying all /acl/ requests';
    let sig: string;
    try {
      const st = statSync(this.path);
      sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch (err) {
      this.signature = null;
      this.log(`ACCESS FILE ERROR: cannot stat ${this.path}: ${(err as Error).message}; ${kept}`);
      return;
    }
    if (sig === this.signature) return;
    try {
      const parsed = parseAccessFile(readFileSync(this.path, 'utf8'));
      if (parsed.ok) {
        this.current = parsed.access;
        this.signature = sig;
        return;
      }
      this.signature = sig;
      this.log(`ACCESS FILE ERROR: ${this.path} invalid: ${parsed.error}; ${kept}`);
    } catch (err) {
      this.log(`ACCESS FILE ERROR: cannot read ${this.path}: ${(err as Error).message}; ${kept}`);
    }
  }
}
