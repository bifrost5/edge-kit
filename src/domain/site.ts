/** Spec for `edgectl site create --owner --name --dist [--host]`. */
export type SiteSpec = {
  owner: string;
  name: string;
  dist: string;
  host?: string;
};

/** Which steps `site create` actually performed (for idempotent re-runs). */
export type SiteCreateResult = {
  containerCreated: boolean;
  aliasAdded: boolean;
  routeRegistered: boolean;
  distCopied: boolean;
};

/** Policy edits for `ownerTargets` (alias allow-list), applied atomically by the adapter. */
export interface SitePolicyPort {
  addAliasTarget(owner: string, alias: string): Promise<void> | void;
  removeAliasTarget(owner: string, alias: string): Promise<void> | void;
}

/** Docker container lifecycle and dist publish for a site. */
export interface SiteContainerPort {
  ensureContainer(containerName: string, spec: SiteSpec): Promise<void> | void;
  removeContainer(containerName: string): Promise<void> | void;
  copyDist(containerName: string, dist: string): Promise<void> | void;
}

/** Route registration for a site endpoint. */
export interface SiteRoutePort {
  registerRoute(spec: SiteSpec): Promise<void> | void;
  unregisterRoute(owner: string, name: string): Promise<void> | void;
}

const LABEL_RE = /^[a-z0-9-]+$/;

/**
 * Pure validation for site create inputs.
 * Rejects missing owner/name/dist, or owner/name outside lowercase letters, digits and hyphens.
 * Error messages name the field.
 */
export function validateSiteSpec(spec: Partial<SiteSpec> | null | undefined): string[] {
  const errors: string[] = [];
  if (spec == null || typeof spec !== 'object') {
    return ['owner is required', 'name is required', 'dist is required'];
  }

  const owner = typeof spec.owner === 'string' ? spec.owner : '';
  const name = typeof spec.name === 'string' ? spec.name : '';
  const dist = typeof spec.dist === 'string' ? spec.dist : '';

  if (owner.trim() === '') {
    errors.push('owner is required');
  } else if (!LABEL_RE.test(owner)) {
    errors.push('owner must be lowercase letters, digits and hyphens');
  }

  if (name.trim() === '') {
    errors.push('name is required');
  } else if (!LABEL_RE.test(name)) {
    errors.push('name must be lowercase letters, digits and hyphens');
  }

  if (dist.trim() === '') {
    errors.push('dist is required');
  }

  return errors;
}

/** Deterministic container name and default public host label from owner + name. */
export function deriveSiteNames(owner: string, name: string): {
  containerName: string;
  defaultHost: string;
} {
  return {
    containerName: `${owner}--${name}`,
    defaultHost: `${owner}-${name}`,
  };
}

/** Container-name helper (stable for the same owner and name). */
export function siteContainerName(owner: string, name: string): string {
  return deriveSiteNames(owner, name).containerName;
}
