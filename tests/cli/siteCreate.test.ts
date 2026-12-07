import test from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const EDGECTL_BIN = path.join(REPO_ROOT, 'bin', 'edgectl');

type RunResult = { code: number | null; stdout: string; stderr: string };

function runEdgectl(args: string[], env: Record<string, string | undefined>): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(EDGECTL_BIN, args, { env: { ...process.env, ...env } });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));
    proc.on('error', reject);
    proc.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const POLICY = {
  reservedOwners: ['foundry*', 'apps', 'admin', 'api', 'control', 'connect'],
  allowedHosts: ['acme-docs'],
  ownerCidrs: { acme: ['172.30.0.0/16'] },
};

const NETWORK = [
  {
    IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] },
    Containers: {
      abc: { Name: 'acme--docs', IPv4Address: '172.30.0.5/16', Aliases: ['acme-docs'] },
    },
  },
];

// Fake docker: logs every call; `ps` lists the container once `run` has been seen.
const FAKE_DOCKER = `#!/usr/bin/env bash
echo "$@" >> "$FAKE_DOCKER_LOG"
case "$1" in
  ps) [ -f "$FAKE_DOCKER_LOG.ran" ] && echo "acme--docs" ;;
  run) touch "$FAKE_DOCKER_LOG.ran" ;;
  rm) rm -f "$FAKE_DOCKER_LOG.ran" ;;
  network) cat "$FAKE_DOCKER_NETWORK" ;;
esac
exit 0
`;

async function setup(): Promise<{ tmp: string; dist: string; log: string; env: Record<string, string> }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'edgectl-site-'));
  const bin = path.join(tmp, 'bin');
  const dist = path.join(tmp, 'dist');
  const log = path.join(tmp, 'docker.log');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(dist, { recursive: true });
  await fs.mkdir(path.join(tmp, 'dynamic'), { recursive: true });
  await fs.writeFile(path.join(dist, 'index.html'), '<h1>hi</h1>');
  await fs.writeFile(path.join(bin, 'docker'), FAKE_DOCKER, { mode: 0o755 });
  await fs.writeFile(path.join(tmp, 'network.json'), JSON.stringify(NETWORK));
  await fs.writeFile(path.join(tmp, 'policy.json'), JSON.stringify(POLICY));
  const env = {
    EDGEKIT_STATE_DIR: path.join(tmp, 'state'),
    EDGEKIT_DYNAMIC_DIR: path.join(tmp, 'dynamic'),
    EDGEKIT_POLICY: path.join(tmp, 'policy.json'),
    EDGEKIT_SITES_DIR: path.join(tmp, 'sites'),
    EDGEKIT_NETWORK: 'edgekit-net',
    FAKE_DOCKER_LOG: log,
    FAKE_DOCKER_NETWORK: path.join(tmp, 'network.json'),
    PATH: `${bin}:${process.env.PATH ?? ''}`,
  };
  return { tmp, dist, log, env };
}

test('site commands exit 3 when EDGEKIT_SITE_CREATE is unset', async () => {
  const { tmp, dist, env } = await setup();
  try {
    for (const sub of ['create', 'deploy', 'remove']) {
      const r = await runEdgectl(['site', sub, '--owner', 'acme', '--name', 'docs', '--dist', dist], { ...env, EDGEKIT_SITE_CREATE: undefined });
      assert.equal(r.code, 3, `${sub}: ${r.stderr}`);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('site create without --name exits non-zero, not 3, and names the field', async () => {
  const { tmp, dist, env } = await setup();
  try {
    const r = await runEdgectl(['site', 'create', '--owner', 'acme', '--dist', dist], { ...env, EDGEKIT_SITE_CREATE: '1' });
    assert.notEqual(r.code, 0);
    assert.notEqual(r.code, 3);
    assert.match(r.stderr, /name/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('site create succeeds twice, then remove undoes it', async () => {
  const { tmp, dist, log, env } = await setup();
  const on = { ...env, EDGEKIT_SITE_CREATE: '1' };
  try {
    const args = ['site', 'create', '--owner', 'acme', '--name', 'docs', '--dist', dist];
    const first = await runEdgectl(args, on);
    assert.equal(first.code, 0, first.stderr);
    const second = await runEdgectl(args, on);
    assert.equal(second.code, 0, second.stderr);

    const calls = (await fs.readFile(log, 'utf8')).split('\n');
    assert.equal(calls.filter((c) => c.startsWith('run ')).length, 1);
    const runCall = calls.find((c) => c.startsWith('run ')) ?? '';
    assert.match(runCall, /--network edgekit-net/);

    const policy = JSON.parse(await fs.readFile(env.EDGEKIT_POLICY, 'utf8')) as { ownerTargets: Record<string, string[]> };
    assert.deepEqual(policy.ownerTargets.acme, ['acme-docs']);
    const routes = JSON.parse((await runEdgectl(['list'], on)).stdout) as { id: string }[];
    assert.deepEqual(routes.map((r) => r.id), ['acme--docs']);
    assert.equal(await fs.readFile(path.join(env.EDGEKIT_SITES_DIR, 'acme--docs', 'html', 'index.html'), 'utf8'), '<h1>hi</h1>');

    const dep = await runEdgectl(['site', 'deploy', '--owner', 'acme', '--name', 'docs', '--dist', dist], on);
    assert.equal(dep.code, 0, dep.stderr);

    const rm = await runEdgectl(['site', 'remove', '--owner', 'acme', '--name', 'docs'], on);
    assert.equal(rm.code, 0, rm.stderr);
    assert.deepEqual(JSON.parse((await runEdgectl(['list'], on)).stdout), []);
    const after = JSON.parse(await fs.readFile(env.EDGEKIT_POLICY, 'utf8')) as { ownerTargets: Record<string, string[]> };
    assert.deepEqual(after.ownerTargets.acme, []);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
