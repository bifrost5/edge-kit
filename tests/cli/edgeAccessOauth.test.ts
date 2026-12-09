import test from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const EDGECTL_BIN = path.join(REPO_ROOT, 'bin', 'edgectl');

function createTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runEdgectl(
  args: string[],
  env: Record<string, string | undefined>
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(EDGECTL_BIN, args, {
      env: {
        ...process.env,
        ...env,
      },
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });

    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    proc.on('error', (err) => {
      reject(err);
    });

    proc.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

// Simplest option: spawn bin/edgectl (bash) rather than `node bin/edgectl`, which cannot execute the shell wrapper.
test('edge access --oauth without --apply does not throw ReferenceError for MANAGED_OAUTH_AGENT', async () => {
  const tmpDir = await createTempDir('edgectl-edge-access-oauth-');
  try {
    const res = await runEdgectl(
      [
        'edge',
        'access',
        'example.invalid/path',
        '--name',
        't',
        '--policy',
        '{"decision":"allow","include":[{"email":{"email":"a@example.com"}}]}',
        '--oauth',
      ],
      {
        EDGEKIT_STATE_DIR: tmpDir,
        EDGEKIT_DYNAMIC_DIR: undefined,
        EDGEKIT_POLICY: undefined,
        EDGEKIT_ENABLED: undefined,
        CF_API_TOKEN: 'fake-test-token',
        CF_ACCOUNT_ID: 'fake-account-id',
      }
    );
    assert.doesNotMatch(res.stderr, /is not defined/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
