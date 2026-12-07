import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';
import { RouteManager } from '../application/routeManager.ts';
import { createSite, deploySite, removeSite, type SitePorts, type SiteRecord, type SiteRecordStore } from '../application/siteService.ts';
import { DockerTargetResolver } from '../adapters/dockerTargetResolver.ts';
import { FileQuotaState } from '../adapters/fileQuotaState.ts';
import { FileRouteStore, atomicWrite } from '../adapters/fileStore.ts';
import { SiteContainerAdapter } from '../adapters/siteContainer.ts';
import { FileSitePolicy } from '../adapters/sitePolicy.ts';
import { TraefikFileRenderer } from '../adapters/traefikRenderer.ts';
import { deriveSiteNames, validateSiteSpec, type SitePolicyPort, type SiteRoutePort, type SiteSpec } from '../domain/site.ts';
import { deriveId, type Policy } from '../domain/routeSpec.ts';

type Flags = Record<string, string | boolean>;

const SITE_PORT = 80;

function str(flags: Flags, key: string): string | undefined {
  const v = flags[key];
  return typeof v === 'string' ? v : undefined;
}

/** File-backed record of what `site create` made, kept under the state dir. */
class FileSiteRecordStore implements SiteRecordStore {
  private dir: string;
  constructor(stateDir: string) {
    this.dir = path.join(stateDir, 'sites');
  }
  private file(owner: string, name: string): string {
    return path.join(this.dir, `${owner}--${name}.json`);
  }
  async get(owner: string, name: string): Promise<SiteRecord | undefined> {
    try {
      return JSON.parse(await fs.readFile(this.file(owner, name), 'utf8')) as SiteRecord;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }
  async put(record: SiteRecord): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true });
    await atomicWrite(this.file(record.owner, record.name), `${JSON.stringify(record, null, 2)}\n`);
  }
  async delete(owner: string, name: string): Promise<void> {
    await fs.rm(this.file(owner, name), { force: true });
  }
}

/** Route registration through the same RouteManager that `edgectl register` uses. */
class ManagerSiteRoute implements SiteRoutePort {
  private env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv) {
    this.env = env;
  }

  // Built per call so the policy is read after the alias target was added.
  private async manager(): Promise<RouteManager> {
    const stateDir = this.env.EDGEKIT_STATE_DIR as string;
    const policy = JSON.parse(await fs.readFile(this.env.EDGEKIT_POLICY as string, 'utf8')) as Policy;
    const network = this.env.EDGEKIT_NETWORK || 'edgekit-net';
    return new RouteManager({
      store: new FileRouteStore(stateDir),
      renderer: new TraefikFileRenderer(this.env.EDGEKIT_DYNAMIC_DIR as string),
      quota: new FileQuotaState(stateDir),
      clock: { now: () => Date.now() },
      policy,
      aliasTargets: true,
      resolver: new DockerTargetResolver({ network }),
    });
  }

  async registerRoute(spec: SiteSpec): Promise<void> {
    const { defaultHost } = deriveSiteNames(spec.owner, spec.name);
    await (await this.manager()).register({
      id: deriveId(spec.owner, spec.name),
      owner: spec.owner,
      host: spec.host ?? defaultHost,
      target: `http://${defaultHost}:${SITE_PORT}`,
      stripPrefix: true,
    });
  }

  async unregisterRoute(owner: string, name: string): Promise<void> {
    await (await this.manager()).unregister(deriveId(owner, name));
  }
}

function buildPorts(env: NodeJS.ProcessEnv, flags: Flags): SitePorts {
  const container = new SiteContainerAdapter({ image: str(flags, 'image'), restart: str(flags, 'restart'), env });
  const policy = new FileSitePolicy(env.EDGEKIT_POLICY as string);
  const route = new ManagerSiteRoute(env);
  const store = new FileRouteStore(env.EDGEKIT_STATE_DIR as string);
  const policyPort: SitePolicyPort = policy;
  return {
    policy: policyPort,
    container,
    route,
    store: new FileSiteRecordStore(env.EDGEKIT_STATE_DIR as string),
    probe: {
      containerExists: (n) => container.exists(n),
      routeExists: async (owner, name) => (await store.list()).some((r) => r.id === deriveId(owner, name)),
    },
  };
}

/**
 * `edgectl site create|deploy|remove`. Gated by EDGEKIT_SITE_CREATE=1; when off
 * it prints 'edgekit disabled' and exits 3, like the other disabled commands.
 */
export async function runSiteCli(flags: Flags, positionals: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (env.EDGEKIT_SITE_CREATE !== '1') {
    process.stderr.write('edgekit disabled\n');
    process.exit(3);
  }

  const sub = positionals[0];
  if (sub !== 'create' && sub !== 'deploy' && sub !== 'remove') {
    process.stderr.write('site requires a subcommand: create, deploy or remove\n');
    process.exit(2);
  }

  const spec: Partial<SiteSpec> = { owner: str(flags, 'owner'), name: str(flags, 'name') };
  if (sub !== 'remove') spec.dist = str(flags, 'dist');
  const host = str(flags, 'host');
  if (sub === 'create' && host !== undefined) spec.host = host;
  // remove takes no --dist; validate with a placeholder so only owner/name are checked.
  const errors = validateSiteSpec(sub === 'remove' ? { ...spec, dist: '-' } : spec);
  if (errors.length > 0) {
    process.stderr.write(`Validation failed: ${errors.join('; ')}\n`);
    process.exit(2);
  }

  if (!env.EDGEKIT_STATE_DIR || !env.EDGEKIT_DYNAMIC_DIR || !env.EDGEKIT_POLICY) {
    process.stderr.write('Missing required environment variable(s)\n');
    process.exit(1);
  }

  const full = spec as SiteSpec;
  try {
    const ports = buildPorts(env, flags);
    if (sub === 'create') {
      process.stdout.write(JSON.stringify(await createSite(full, ports), null, 2) + '\n');
    } else if (sub === 'deploy') {
      await deploySite(full, ports);
    } else {
      await removeSite({ ...full, dist: '' }, ports);
    }
    process.exit(0);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${msg}\n`);
    process.exit(msg.startsWith('Validation failed:') ? 2 : 1);
  }
}
