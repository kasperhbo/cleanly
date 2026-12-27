// Bundles tests/*.test.ts (with a stand-in for Electron) and runs them with Node's own test runner.
import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const out = mkdtempSync(path.join(os.tmpdir(), 'cleanly-tests-'));
let status = 1;
try {
  const entryPoints = readdirSync('tests').filter((f) => f.endsWith('.test.ts')).map((f) => path.join('tests', f));
  await esbuild.build({
    entryPoints,
    outdir: out,
    outExtension: { '.js': '.cjs' },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    alias: { electron: './tests/electron-stub.ts' },
    logLevel: 'warning',
  });
  const files = readdirSync(out).filter((f) => f.endsWith('.cjs')).map((f) => path.join(out, f));
  status = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' }).status ?? 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
process.exit(status);
