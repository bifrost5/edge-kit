import test from 'node:test';
import assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { spawn } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const EDGECTL_BIN = path.join(REPO_ROOT, 'bin', 'edgectl');

test('edge access --oauth does not throw ReferenceError when CF_* are unset', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'edgectl-edge-oauth-'));
  try {
    const base = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !k.startsWith('CF_') && !k.startsWith('EDGEKIT_'))
    );
    const res = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const proc = spawn(
        EDGECTL_BIN,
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
          env: {
            ...base,
            EDGEKIT_STATE_DIR: tmpDir,
          },
        }
      );
      let stdout = '';
      let stderr = '';
      proc.stdout.on('data', (d) => {
        stdout += d.toString();
      });
      proc.stderr.on('data', (d) => {
        stderr += d.toString();
      });
      proc.on('error', reject);
      proc.on('close', (code) => {
        resolve({ code, stdout, stderr });
      });
    });
    assert.doesNotMatch(res.stderr, /is not defined/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
