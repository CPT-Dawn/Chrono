import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../scripts/release/release';

export const readRoot = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPTS = fileURLToPath(new URL('../scripts/release', import.meta.url));
export const NODE = ['--experimental-strip-types', '--no-warnings'];
export const { newsFile } = readConfig();

/** A throwaway repo whose last release is 1.2.3, and the release scripts run in it. */
export function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  // The signing and hooks of whoever runs this stay out of it.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    PUBLISHED: 'v1.2.3',
  };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env, stdio: 'pipe' });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  const change = (path: string, text: string, message: string) => {
    write(path, text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };
  const repo = {
    dir,
    env,
    git,
    write,
    change,
    scripts: SCRIPTS,
    read: (path: string) => readFileSync(join(dir, path), 'utf8'),
    release: (...args: string[]) =>
      execFileSync('node', [...NODE, join(SCRIPTS, 'release.ts'), ...args], { cwd: dir, encoding: 'utf8', env, stdio: 'pipe' }),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
  git('init', '-q', '-b', 'main');
  change('src/a.ts', '1', 'feat: begin');
  if (newsFile) change(newsFile, "export const NEWS_VERSION = '1.2.0';\n", 'feat: news');
  change('package.json', '{\n  "name": "app",\n  "version": "1.2.3"\n}\n', 'chore(release): 1.2.3');
  git('tag', 'v1.2.3');
  return repo;
}
