/**
 * Read in-the-loop's tracked files from git objects at one pinned commit, never from the working tree,
 * so a pull at the same SHA reads the same bytes. Read-only: only `git ls-tree`, `cat-file` and `log`.
 */
import { execFileSync } from 'node:child_process';

const MAX = 4 * 1024 * 1024 * 1024;

export class GitAt {
  readonly repo: string;
  readonly sha: string;
  constructor(repo: string, rev = 'HEAD') {
    this.repo = repo;
    this.sha = this.git(['rev-parse', '--verify', `${rev}^{commit}`]).trim();
  }

  git(args: string[], input?: string): string {
    return execFileSync('git', ['-C', this.repo, ...args], {
      encoding: 'utf8',
      maxBuffer: MAX,
      input,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  }

  /** Every tracked path under the given prefixes at the pinned commit. */
  list(...prefixes: string[]): string[] {
    const out = this.git(['ls-tree', '-r', '--name-only', this.sha, '--', ...prefixes]);
    return out.split('\n').filter(Boolean);
  }

  /** Read many files in one `git cat-file --batch`. Missing paths map to undefined. */
  readMany(paths: string[]): Map<string, string> {
    const result = new Map<string, string>();
    if (paths.length === 0) return result;
    const input = paths.map((p) => `${this.sha}:${p}`).join('\n') + '\n';
    const buf = execFileSync('git', ['-C', this.repo, 'cat-file', '--batch'], {
      input,
      maxBuffer: MAX,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    let pos = 0;
    for (const path of paths) {
      const nl = buf.indexOf(0x0a, pos);
      const header = buf.subarray(pos, nl).toString('utf8');
      pos = nl + 1;
      if (header.endsWith(' missing')) continue;
      const size = Number(header.split(' ')[2]);
      result.set(path, buf.subarray(pos, pos + size).toString('utf8'));
      pos += size + 1; // content plus the trailing newline
    }
    return result;
  }

  read(path: string): string | undefined {
    return this.readMany([path]).get(path);
  }

  json<T = unknown>(path: string): T | undefined {
    const s = this.read(path);
    return s === undefined ? undefined : (JSON.parse(s) as T);
  }

  /**
   * When each path was first added on the first-parent line up to the pinned commit, as an ISO time.
   * One `git log` over all paths; renames are not followed (a moved record keeps its newest add).
   */
  firstAdded(pathspecs: string[]): Map<string, string> {
    const out = this.git([
      'log', this.sha, '--first-parent', '--diff-merges=first-parent', '--diff-filter=A', '--no-renames', '--format=%x00%cI', '--name-only', '--', ...pathspecs,
    ]);
    const added = new Map<string, string>();
    for (const block of out.split('\x00')) {
      const lines = block.split('\n').filter(Boolean);
      const when = lines.shift();
      if (!when) continue;
      for (const p of lines) {
        // log is newest first: keep overwriting so the oldest add wins
        added.set(p, when);
      }
    }
    return added;
  }

  /** Commit time (UTC ISO) and whether it carries an LLM-Trace trailer, for every commit up to the pin. */
  commits(): Array<{ at: string; traced: boolean }> {
    const out = this.git(['log', this.sha, '--format=%cI%x09%(trailers:key=LLM-Trace,valueonly,separator=%x2C)']);
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [at = '', trailer = ''] = l.split('\t');
        return { at: new Date(at).toISOString(), traced: trailer.trim().length > 0 };
      });
  }

  /** Tracked files changed between the pin and the working tree (to warn about a dirty pull). */
  dirty(...prefixes: string[]): string[] {
    return this.git(['status', '--porcelain', '--', ...prefixes]).split('\n').filter(Boolean);
  }
}
