import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import { readConfig } from '../scripts/release/release';

export const readRoot = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const SCRIPTS = fileURLToPath(new URL('../scripts/release', import.meta.url));
export const NODE = ['--experimental-strip-types', '--no-warnings'];
export const { newsFile } = readConfig();

/** Writes a zip, uncompressed, that the real unzip reads. */
export function writeZip(path: string, files: Record<string, string>) {
  const entries: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const [name, data] = [Buffer.from(file), Buffer.from(text)];
    const about = Buffer.alloc(26); // what a file's own header and its line in the directory share
    about.writeUInt16LE(20, 0);
    about.writeUInt16LE(33, 8); // 1 January 1980
    about.writeUInt32LE(crc32(data), 10);
    about.writeUInt32LE(data.length, 14);
    about.writeUInt32LE(data.length, 18);
    about.writeUInt16LE(name.length, 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    entries.push(Buffer.from('PK\x03\x04'), about, name, data);
    directory.push(Buffer.from('PK\x01\x02\x14\x00'), about, rest, name);
    offset += 30 + name.length + data.length;
  }
  const end = Buffer.alloc(18);
  const count = Object.keys(files).length;
  end.writeUInt16LE(count, 4);
  end.writeUInt16LE(count, 6);
  end.writeUInt32LE(Buffer.concat(directory).length, 8);
  end.writeUInt32LE(offset, 12);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.concat([...entries, ...directory, Buffer.from('PK\x05\x06'), end]));
}

/** What gh answers about the repo on GitHub. */
interface GitHub {
  releases: { tagName: string; isDraft: boolean }[];
  /** The commit statuses of every commit. */
  statuses: { context: string; target_url: string | null }[];
  /** The workflow runs, by id. */
  runs: Record<string, object>;
}

/** A throwaway repo whose last release is 1.2.3, and the release scripts run in it. */
export function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  const tools = mkdtempSync(join(tmpdir(), 'tools-'));
  /** Puts a stand-in for a command first on the PATH. */
  const command = (name: string, text: string) => {
    writeFileSync(join(tools, name), `#!/usr/bin/env bash\n${text}\n`);
    chmodSync(join(tools, name), 0o755);
  };
  const github = (answers: Partial<GitHub>) => {
    for (const [name, answer] of Object.entries(answers)) writeFileSync(join(tools, `${name}.json`), JSON.stringify(answer));
  };
  /**
   * gh answers what release.ts reads from the files above, through the --jq it
   * was given, and fails for a run GitHub doesn't know. Anything else it logs,
   * and answers with this shell, where $* is what was asked.
   */
  const gh = (answer = '') =>
    command(
      'gh',
      `shopt -s extglob
cd "${tools}"
filter=.; for ((i = 1; i < $#; i++)); do if [ "\${!i}" = --jq ]; then next=$((i + 1)); filter=\${!next}; fi; done
case "$*" in
  "release list"*) exec jq -r "$filter" releases.json ;;
  "api repos/"*"/commits/"*"/statuses?"*) exec jq -r "$filter" statuses.json ;;
  "api repos/"*"/actions/runs/"*([0-9])) exec jq -e --arg id "\${2##*/}" '.[$id]' runs.json ;;
esac
echo "$*" >> gh.log
cd "$OLDPWD"
${answer}`,
    );
  /** Every other call of gh, as one line each. */
  const calls = () => (existsSync(join(tools, 'gh.log')) ? readFileSync(join(tools, 'gh.log'), 'utf8').split('\n').filter(Boolean) : []);
  github({ releases: [{ tagName: 'v1.2.3', isDraft: false }], statuses: [], runs: {} });
  gh();
  // The signing and hooks of whoever runs this stay out of it.
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    PATH: `${tools}:${process.env.PATH}`,
  };
  // Of the CI run these tests may be part of.
  delete (env as NodeJS.ProcessEnv).GITHUB_RUN_ID;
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
    /** Commits this version and tags it, the way the release workflow does. Returns the commit. */
    tag: (version: string) => {
      change('package.json', `{\n  "name": "app",\n  "version": "${version}"\n}\n`, `chore(release): ${version}`);
      git('tag', `v${version}`);
      return git('rev-parse', 'HEAD').trim();
    },
    command,
    github,
    /** Says that run 5 of the release workflow tagged HEAD and ended like this. */
    taggedBy: (run: object, ...statuses: string[]) =>
      github({
        statuses: ['Lint', ...statuses].map((context) => ({ context, target_url: 'https://github.com/o/r/actions/runs/5/job/6' })),
        runs: { 5: { path: '.github/workflows/release.yml', head_branch: 'main', head_sha: git('rev-parse', 'HEAD^').trim(), ...run } },
      }),
    gh,
    calls,
    scripts: SCRIPTS,
    read: (path: string) => readFileSync(join(dir, path), 'utf8'),
    release: (...args: string[]) =>
      execFileSync('node', [...NODE, join(SCRIPTS, 'release.ts'), ...args], { cwd: dir, encoding: 'utf8', env, stdio: 'pipe' }),
    remove: () => {
      for (const each of [dir, tools]) rmSync(each, { recursive: true, force: true });
    },
  };
  git('init', '-q', '-b', 'main');
  change('src/a.ts', '1', 'feat: begin');
  if (newsFile) change(newsFile, "export const NEWS_VERSION = '1.2.0';\n", 'feat: news');
  change('package.json', '{\n  "name": "app",\n  "version": "1.2.3"\n}\n', 'chore(release): 1.2.3');
  git('tag', 'v1.2.3');
  return repo;
}
