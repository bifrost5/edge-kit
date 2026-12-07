import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { deriveSiteNames, type SiteContainerPort, type SiteSpec } from '../domain/site.ts';

export type CommandRunner = (cmd: string, args: string[]) => Promise<string>;

const defaultRunner: CommandRunner = (cmd, args) =>
  new Promise((res, reject) => {
    execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else res(stdout);
    });
  });

export type SiteContainerOptions = {
  /** Command runner; the default calls the real docker CLI. */
  run?: CommandRunner;
  /** Image for the site container. Default `nginx:alpine`. */
  image?: string;
  /** Docker restart policy. Default `unless-stopped`. */
  restart?: string;
  /** Host directory holding per-site config and served files. */
  sitesDir?: string;
  /** Environment to read EDGEKIT_NETWORK from. Default `process.env`. */
  env?: Record<string, string | undefined>;
};

export const DEFAULT_SITE_IMAGE = 'nginx:alpine';
export const DEFAULT_SITE_RESTART = 'unless-stopped';

/** Static nginx server config for a site served from /usr/share/nginx/html. */
export function renderNginxConfig(): string {
  return [
    'server {',
    '  listen 80;',
    '  server_name _;',
    '  root /usr/share/nginx/html;',
    '  index index.html;',
    '  location / {',
    '    try_files $uri $uri/ /index.html;',
    '  }',
    '}',
    '',
  ].join('\n');
}

export class SiteContainerAdapter implements SiteContainerPort {
  private run: CommandRunner;
  private image: string;
  private restart: string;
  private sitesDir: string;
  private env: Record<string, string | undefined>;

  constructor(opts: SiteContainerOptions = {}) {
    this.run = opts.run ?? defaultRunner;
    this.image = opts.image ?? DEFAULT_SITE_IMAGE;
    this.restart = opts.restart ?? DEFAULT_SITE_RESTART;
    this.env = opts.env ?? process.env;
    this.sitesDir = resolve(opts.sitesDir ?? this.env.EDGEKIT_SITES_DIR ?? 'dynamic/sites');
  }

  private network(): string {
    const net = this.env.EDGEKIT_NETWORK;
    if (net === undefined || net.trim() === '') {
      throw new Error('EDGEKIT_NETWORK is not set; it names the docker network the site container joins');
    }
    return net;
  }

  private htmlDir(containerName: string): string {
    return join(this.sitesDir, containerName, 'html');
  }

  private confPath(containerName: string): string {
    return join(this.sitesDir, containerName, 'default.conf');
  }

  async exists(containerName: string): Promise<boolean> {
    const out = await this.run('docker', [
      'ps', '-a', '--filter', `name=^/${containerName}$`, '--format', '{{.Names}}',
    ]);
    return out.split('\n').some((l) => l.trim() === containerName);
  }

  async ensureContainer(containerName: string, spec: SiteSpec): Promise<void> {
    const network = this.network();
    if (await this.exists(containerName)) return;

    await mkdir(this.htmlDir(containerName), { recursive: true });
    await writeFile(this.confPath(containerName), renderNginxConfig());

    await this.run('docker', [
      'run', '-d',
      '--name', containerName,
      '--network', network,
      '--network-alias', deriveSiteNames(spec.owner, spec.name).defaultHost,
      '--restart', this.restart,
      '-v', `${this.confPath(containerName)}:/etc/nginx/conf.d/default.conf:ro`,
      '-v', `${this.htmlDir(containerName)}:/usr/share/nginx/html:ro`,
      this.image,
    ]);
  }

  async removeContainer(containerName: string): Promise<void> {
    await this.run('docker', ['rm', '-f', containerName]);
  }

  async copyDist(containerName: string, dist: string): Promise<void> {
    const html = this.htmlDir(containerName);
    await mkdir(html, { recursive: true });
    for (const entry of await readdir(html)) {
      await rm(join(html, entry), { recursive: true, force: true });
    }
    await cp(resolve(dist), html, { recursive: true });
  }
}
