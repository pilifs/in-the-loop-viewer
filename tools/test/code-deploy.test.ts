/** Run the actual deploy script against isolated local stand-ins. No deployment or network access. */
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

it('keeps code-only deployments off the data plane and explicitly requested fixture uploads isolated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'viewer-code-deploy-'));
  try {
    for (const path of ['tools', 'apps/site/dist/client/_astro', 'apps/ingest', '.data/in-the-loop/snapshots']) {
      mkdirSync(join(dir, path), { recursive: true });
    }
    for (const program of ['npm', 'npx']) {
      const path = join(dir, program);
      writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LOG"\n');
      chmodSync(path, 0o700);
    }
    copyFileSync(new URL('../deploy-dev.ts', import.meta.url), join(dir, 'tools/deploy-dev.ts'));
    writeFileSync(join(dir, '.data/in-the-loop/latest.json'), '{"snapshot":"sample"}');
    writeFileSync(join(dir, '.data/in-the-loop/snapshots/sample.json'), '{"documents":{"meta":"example"}}');
    writeFileSync(join(dir, 'apps/site/dist/client/_astro/style.css'), 'html{}');
    const log = join(dir, 'deploy-actions');
    function run(...flags: string[]) {
      writeFileSync(log, '');
      execFileSync(process.execPath, ['tools/deploy-dev.ts', '--no-push', '--force-upload', ...flags], {
        env: { PATH: dir, LOG: log } as unknown as NodeJS.ProcessEnv, cwd: dir, stdio: 'pipe',
      });
      return readFileSync(log, 'utf8');
    }
    const normal = run();
    expect(normal).toContain('_astro/style.css');
    expect(normal).not.toContain('latest.json');
    expect(run('--no-data')).toBe(normal);
    const fixtures = run('--upload-fixtures');
    expect(fixtures).toContain('loop-dev-static/fixtures/in-the-loop/latest.json');
    expect(fixtures).not.toContain('loop-dev-static/data/');
    writeFileSync(join(dir, '.data/in-the-loop/latest.json'), '{"guarded":true,"snapshot":"sample"}');
    expect(() => run('--upload-fixtures')).toThrow(/only legacy local fixtures/);
    expect(readFileSync(log, 'utf8')).toBe('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
