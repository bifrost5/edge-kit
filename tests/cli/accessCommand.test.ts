import test from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const EDGECTL_BIN = path.join(REPO_ROOT, 'bin', 'edgectl');

type RunResult = { code: number | null; stdout: string; stderr: string };

function run(args: string[], env: Record<string, string>): Promise<RunResult> {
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

async function setup(): Promise<{ tmp: string; file: string; env: Record<string, string> }> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'edgectl-access-'));
  await fs.mkdir(path.join(tmp, 'dynamic'), { recursive: true });
  const policyFile = path.join(tmp, 'policy.json');
  await fs.writeFile(policyFile, JSON.stringify({ reservedOwners: ['admin'], allowedHosts: ['sites.example.com'], ownerCidrs: { alice: ['10.20.0.0/16'] } }));
  const env = {
    EDGEKIT_ACCESS_DIR: path.join(tmp, 'access'),
    EDGEKIT_BACKUP_DIR: path.join(tmp, 'BACKUPS'),
    EDGEKIT_STATE_DIR: path.join(tmp, 'state'),
    EDGEKIT_DYNAMIC_DIR: path.join(tmp, 'dynamic'),
    EDGEKIT_POLICY: policyFile,
    EDGEKIT_ENABLED: '1',
  };
  return { tmp, file: path.join(tmp, 'access', 'access.json'), env };
}

test('add-person, set-route, remove-person change the file; repeats are no-ops', async () => {
  const { file, env } = await setup();

  let r = await run(['access', 'add-person', 'Bob@Example.com', 'admin'], env);
  assert.equal(r.code, 0, r.stderr);
  const first = await fs.readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(first).people, { 'bob@example.com': ['admin'] });
  r = await run(['access', 'add-person', 'Bob@Example.com', 'admin'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), first);

  r = await run(['access', 'set-route', 'alice-a', 'bob@example.com'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).routeAccess, { 'alice-a': ['bob@example.com'] });
  const second = await fs.readFile(file, 'utf8');
  r = await run(['access', 'set-route', 'alice-a', 'bob@example.com'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), second);

  r = await run(['access', 'remove-person', 'bob@example.com'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).people, {});
  const third = await fs.readFile(file, 'utf8');
  r = await run(['access', 'remove-person', 'bob@example.com'], env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(await fs.readFile(file, 'utf8'), third);
});

test('access with bad usage exits 2', async () => {
  const { env } = await setup();
  const r = await run(['access', 'add-person'], env);
  assert.equal(r.code, 2);
});

test('reconcile accepts --rerender and register works with a broken access file', async () => {
  const { tmp, file, env } = await setup();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '{ not json');

  const reg = await run(['register', '--owner', 'alice', '--name', 'a', '--host', 'sites.example.com', '--target', 'http://10.20.0.5:3000'], env);
  assert.equal(reg.code, 0, reg.stderr);

  const rec = await run(['reconcile', '--rerender'], env);
  assert.equal(rec.code, 0, rec.stderr);
  assert.ok(Array.isArray(JSON.parse(rec.stdout).rewritten));
  await fs.rm(tmp, { recursive: true, force: true });
});
