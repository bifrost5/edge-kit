import * as fs from 'node:fs/promises';
import type { SitePolicyPort } from '../domain/site.ts';
import { atomicWrite } from './fileStore.ts';

/**
 * Edits `ownerTargets` in policy.json. Mutual exclusion comes from the existing
 * `flock` that `bin/edgectl` holds around every state-changing command, so no
 * second lock is taken here. Each change writes a `.bak` copy of the previous
 * file, then a temp file renamed over policy.json (via `atomicWrite`).
 */
export class FileSitePolicy implements SitePolicyPort {
  private readonly policyPath: string;

  constructor(policyPath: string) {
    this.policyPath = policyPath;
  }

  /** Returns true when the alias was added, false when it was already present. */
  async addAliasTarget(owner: string, alias: string): Promise<boolean> {
    const { raw, policy } = await this.load();
    const targets = this.targetsOf(policy);
    const current = targets[owner] ?? [];
    if (current.includes(alias)) return false;
    targets[owner] = [...current, alias];
    policy['ownerTargets'] = targets;
    await this.save(raw, policy);
    return true;
  }

  /** Returns true when an alias entry was removed, false when none existed. */
  async removeAliasTarget(owner: string, alias: string): Promise<boolean> {
    const { raw, policy } = await this.load();
    const targets = this.targetsOf(policy);
    const current = targets[owner];
    if (!current || !current.includes(alias)) return false;
    targets[owner] = current.filter((a) => a !== alias);
    policy['ownerTargets'] = targets;
    await this.save(raw, policy);
    return true;
  }

  private targetsOf(policy: Record<string, unknown>): Record<string, string[]> {
    const t = policy['ownerTargets'];
    return t && typeof t === 'object' ? (t as Record<string, string[]>) : {};
  }

  private async load(): Promise<{ raw: string; policy: Record<string, unknown> }> {
    const raw = await fs.readFile(this.policyPath, 'utf8');
    const policy = JSON.parse(raw) as Record<string, unknown>;
    return { raw, policy };
  }

  private async save(previousRaw: string, policy: Record<string, unknown>): Promise<void> {
    await atomicWrite(`${this.policyPath}.bak`, previousRaw);
    await atomicWrite(this.policyPath, `${JSON.stringify(policy, null, 2)}\n`);
  }
}
