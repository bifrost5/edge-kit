import {
  deriveSiteNames,
  validateSiteSpec,
  type SiteContainerPort,
  type SiteCreateResult,
  type SitePolicyPort,
  type SiteRoutePort,
  type SiteSpec,
} from '../domain/site.ts';

/** What `site create` made for one site; `removeSite` undoes only these parts. */
export type SiteRecord = {
  owner: string;
  name: string;
  made: SiteCreateResult;
};

/** Small persistence for site records (the adapter decides where they live). */
export interface SiteRecordStore {
  get(owner: string, name: string): Promise<SiteRecord | undefined> | SiteRecord | undefined;
  put(record: SiteRecord): Promise<void> | void;
  delete(owner: string, name: string): Promise<void> | void;
}

/** Optional checks for things that existed before create, so remove never undoes them. */
export interface SitePreexistProbe {
  containerExists?(containerName: string): Promise<boolean> | boolean;
  aliasExists?(owner: string, alias: string): Promise<boolean> | boolean;
  routeExists?(owner: string, name: string): Promise<boolean> | boolean;
}

export type SitePorts = {
  policy: SitePolicyPort;
  container: SiteContainerPort;
  route: SiteRoutePort;
  store: SiteRecordStore;
  probe?: SitePreexistProbe;
};

/** The docker network alias the route targets; independent of the public host. */
function aliasFor(spec: SiteSpec): string {
  return deriveSiteNames(spec.owner, spec.name).defaultHost;
}

/** Idempotent create: container, alias target, route, then dist. Records what it made. */
export async function createSite(spec: SiteSpec, ports: SitePorts): Promise<SiteCreateResult> {
  const errors = validateSiteSpec(spec);
  if (errors.length > 0) {
    throw new Error(`invalid site spec: ${errors.join('; ')}`);
  }
  const { owner, name } = spec;
  const { containerName } = deriveSiteNames(owner, name);
  const alias = aliasFor(spec);
  const { policy, container, route, store, probe } = ports;

  const existing = await store.get(owner, name);
  if (existing) {
    await container.copyDist(containerName, spec.dist);
    return { containerCreated: false, aliasAdded: false, routeRegistered: false, distCopied: true };
  }

  const containerCreated = !(await probe?.containerExists?.(containerName));
  const aliasAdded = !(await probe?.aliasExists?.(owner, alias));
  const routeRegistered = !(await probe?.routeExists?.(owner, name));

  if (containerCreated) await container.ensureContainer(containerName, spec);
  if (aliasAdded) await policy.addAliasTarget(owner, alias);
  if (routeRegistered) await route.registerRoute(spec);
  await container.copyDist(containerName, spec.dist);

  const result: SiteCreateResult = { containerCreated, aliasAdded, routeRegistered, distCopied: true };
  await store.put({ owner, name, made: result });
  return result;
}

/** Copies the dist only; fails when the site was never created. */
export async function deploySite(spec: SiteSpec, ports: SitePorts): Promise<void> {
  const record = await ports.store.get(spec.owner, spec.name);
  if (!record) {
    throw new Error(`site ${spec.owner}/${spec.name} was never created; run site create first`);
  }
  await ports.container.copyDist(deriveSiteNames(spec.owner, spec.name).containerName, spec.dist);
}

/** Reverses only what create made, in reverse order. The dist directory is left in place. */
export async function removeSite(spec: SiteSpec, ports: SitePorts): Promise<void> {
  const { owner, name } = spec;
  const record = await ports.store.get(owner, name);
  if (!record) return;
  const { containerName } = deriveSiteNames(owner, name);
  if (record.made.routeRegistered) await ports.route.unregisterRoute(owner, name);
  if (record.made.aliasAdded) await ports.policy.removeAliasTarget(owner, aliasFor(spec));
  if (record.made.containerCreated) await ports.container.removeContainer(containerName);
  await ports.store.delete(owner, name);
}
