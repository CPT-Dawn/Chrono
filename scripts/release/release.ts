/**
 * Works out the next release from git and writes its version and notes. The
 * same file serves Chrono, Reels Flow and Shorts Flow: what differs between
 * them is in config.json. Used by .github/workflows/release.yml.
 *
 *   plan
 *     Prints base=, version=, bump= and finish= for GITHUB_OUTPUT. PUBLISHED
 *     holds the tags that have a GitHub Release. When the newest tag has none,
 *     an earlier run stopped halfway: finish=true, and version is that tag's.
 *   prepare VERSION NOTES_FILE
 *     Puts VERSION in package.json, CHANGELOG.md (if the repo keeps one) and
 *     the extension's news version (if it has one), and the GitHub Release's
 *     text in NOTES_FILE. Refuses a VERSION these commits don't make.
 *   notes VERSION NOTES_FILE
 *     Only the text, for a version that is tagged already.
 *   base VERSION
 *     Prints the version VERSION follows.
 *   approval VERSION RELEASED BUILT
 *     Prints why the owner has to approve HEAD as VERSION, or nothing. Each
 *     directory holds the last and the new packages, unzipped, in chrome/ and
 *     firefox/.
 *
 * It needs no installed package, because the jobs that run it can write to the
 * repo. Commit messages are data here: git is run without a shell.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

export type Bump = 'major' | 'minor' | 'patch';
export interface Commit {
  hash: string;
  subject: string;
  body: string;
}
export interface Config {
  name: string;
  repo: string;
  chromeId: string;
  firefoxId: string;
  reviewerNotes: string;
  /** The module that names the last version with news for users, where the extension shows a dot for it. */
  newsFile?: string;
}

/** What goes into the packages. A commit that touches none of it is left out. */
const SOURCE = ['src', 'public', 'wxt.config.ts'];
const SHIPPED = [...SOURCE, 'patches', 'package.json', 'bun.lock'];
/** Ends the part of a GitHub Release's text that Firefox Add-ons gets too. */
export const NOTES_END = '<!-- end of notes -->';
const SUBJECT = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<breaking>!)?: (?<text>.+)$/;
const VERSION = /^\d+\.\d+\.\d+$/;

export const readConfig = (): Config => JSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'));

/** Negative when a is older than b, 0 when they are the same. */
export function compareVersions(a: string, b: string): number {
  const [left, right] = [a, b].map((version) => version.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Whether a commit message says anywhere that something breaks: in its subject,
 * in a line a squash kept from another commit, or quoted by a merge or a revert.
 * One marker too many costs the owner a tap. One missed ships a major unasked.
 */
export const marksBreaking = (message: string) =>
  /[\w)]!(\([^)\n]*\))?:/.test(message) || /\bBREAKING\b/.test(message);

const isBreaking = ({ subject, body }: Commit) => marksBreaking(`${subject}\n${body}`);

/** A breaking change makes a major release, a feature a minor one, the rest a patch. */
export function nextVersion(base: string, commits: Commit[], breaking: boolean): { version: string; bump: Bump } {
  const [major, minor, patch] = base.split('.').map(Number) as [number, number, number];
  if (breaking) return { version: `${major + 1}.0.0`, bump: 'major' };
  if (commits.some(({ subject }) => SUBJECT.exec(subject)?.groups?.type === 'feat')) {
    return { version: `${major}.${minor + 1}.0`, bump: 'minor' };
  }
  return { version: `${major}.${minor}.${patch + 1}`, bump: 'patch' };
}

/** Where the changelog puts a commit, or null when a user gets nothing from it. */
function sectionOf(commit: Commit): 'Added' | 'Changed' | 'Fixed' | 'Libraries' | null {
  const { type, scope } = SUBJECT.exec(commit.subject)?.groups ?? {};
  if (scope?.startsWith('deps')) return 'Libraries';
  if (type === 'feat') return 'Added';
  if (type === 'fix') return 'Fixed';
  return type === 'perf' || isBreaking(commit) ? 'Changed' : null;
}

/** Whether these commits bring users something new or fixed, and not only library updates. */
export const hasNews = (commits: Commit[]) =>
  commits.some((commit) => !['Libraries', null].includes(sectionOf(commit)));

/** The changelog entry for these commits, in Keep a Changelog's sections. */
export function notesFor(commits: Commit[], name: string): string {
  const sections: Record<'Added' | 'Changed' | 'Fixed', string[]> = { Added: [], Changed: [], Fixed: [] };
  let libraries = false;
  for (const commit of commits) {
    const section = sectionOf(commit);
    if (section === 'Libraries') libraries = true;
    else if (section) {
      const text = SUBJECT.exec(commit.subject)?.groups?.text ?? commit.subject;
      sections[section].push(`- ${isBreaking(commit) ? '**Breaking:** ' : ''}${sentence(text)}`);
    }
  }
  if (libraries) sections.Changed.push(`- Updated the libraries ${name} is built with.`);
  const written = Object.entries(sections).filter(([, lines]) => lines.length > 0);
  if (written.length === 0) return '### Changed\n\n- Internal changes only. Nothing looks or works differently.';
  return written.map(([title, lines]) => `### ${title}\n\n${lines.join('\n')}`).join('\n\n');
}

/** "stop a stall (#12)" as "Stop a stall.", with @names in code so GitHub notifies nobody. */
function sentence(text: string): string {
  const plain = text.replace(/\s*\(#\d+\)$/, '').replace(/(?<![\w`])@[\w/-]+/g, '`$&`');
  return plain.charAt(0).toUpperCase() + plain.slice(1) + (/[.!?]$/.test(plain) ? '' : '.');
}

/** CHANGELOG.md with an entry for version above base's, and its compare link. */
export function addToChangelog(changelog: string, entry: { version: string; base: string; date: string; notes: string; repo: string }): string {
  const { version, base, date, notes, repo } = entry;
  const heading = `## [${base}]`;
  const link = `[${base}]: `;
  for (const anchor of [heading, link]) {
    if (!changelog.includes(`\n${anchor}`)) throw new Error(`CHANGELOG.md has no line starting "${anchor}", so the ${version} entry has no place. Add it.`);
  }
  return changelog
    .replace(`\n${heading}`, () => `\n## [${version}] - ${date}\n\n${notes}\n\n${heading}`)
    .replace(`\n${link}`, () => `\n[${version}]: https://github.com/${repo}/compare/v${base}...v${version}\n${link}`);
}

/** The GitHub Release's text: the notes, then what only GitHub's readers need. */
export function releaseBody(notes: string, { base, version, repo }: { base: string; version: string; repo: string }): string {
  return `${notes}\n\n${NOTES_END}\n\nGitHub built these packages and attests to it: \`gh attestation verify FILE --repo ${repo}\`.\n\n**Full Changelog**: https://github.com/${repo}/compare/v${base}...v${version}\n`;
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The commits in range, without merges, that touch paths. Without paths: all of them, merges too. */
function log(range: string, paths: string[] = []): Commit[] {
  return git('log', '--format=%H%x1f%s%x1f%b%x1e', ...(paths.length > 0 ? ['--no-merges'] : []), range, '--', ...paths)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash = '', subject = '', body = ''] = record.split('\x1f');
      return { hash, subject, body };
    });
}

/** Leaves out each commit that a later one takes back whole, by hash or by pull request, and the revert. */
export function withoutReverted(commits: Commit[]): Commit[] {
  const gone = new Set<Commit>();
  for (const commit of commits) {
    if (gone.has(commit)) continue;
    const reverted = [...commit.body.matchAll(/^(?:This reverts commit ([0-9a-f]{7,40})|Reverts [\w./-]*#(\d+))\.?$/gm)].flatMap(([, hash, pull]) =>
      commits.filter((other) => (hash ? other.hash.startsWith(hash) : other.subject.endsWith(`(#${pull})`))),
    );
    if (reverted.length > 0) for (const each of [commit, ...reverted]) gone.add(each);
  }
  return commits.filter((commit) => !gone.has(commit));
}

/** The commits from base to end that the release's users get something from. */
function readCommits(base: string, end: string): Commit[] {
  const range = `v${base}..${end}`;
  // Where the source was last the same as base's, every change to it before
  // came to nothing (a feature added and taken out again).
  const unchanged = (hash: string) => git('diff', '--name-only', `v${base}`, hash, '--', ...SOURCE) === '';
  const start = git('rev-list', '--first-parent', range).split('\n').filter(Boolean).find(unchanged) ?? `v${base}`;
  const undone = new Set(log(`v${base}..${start}`, SOURCE).map(({ hash }) => hash));
  return withoutReverted(
    log(range, SHIPPED).filter((commit) => !undone.has(commit.hash) || sectionOf(commit) === 'Libraries'),
  );
}

/**
 * The commits that make a release major: each one that says so, whatever it
 * touches, merges included. A revert never takes it back, since only a person
 * can tell whether it took back all of it.
 */
const readBreaking = (base: string, end: string) => log(`v${base}..${end}`).filter(isBreaking);

/** The released versions that are part of this branch, newest first. */
const releasedVersions = () =>
  git('tag', '--list', 'v*', '--merged', 'HEAD')
    .split('\n')
    .map((tag) => tag.slice(1))
    .filter((version) => VERSION.test(version))
    .sort((a, b) => compareVersions(b, a));

/** The version that version follows. */
function baseOf(version: string): string {
  const base = releasedVersions().find((released) => compareVersions(released, version) < 0);
  if (!base) throw new Error(`No release before ${version} is part of this branch. Fetch the tags, or release the first version by hand.`);
  return base;
}

/** published: the tags with a GitHub Release. Without it, every tag counts as released. */
function plan(published?: string[]) {
  const [latest] = releasedVersions();
  if (!latest) throw new Error('No vX.Y.Z tag is part of this branch. Fetch the tags, or release the first version by hand.');
  const current = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (current !== latest) {
    throw new Error(`package.json says ${current}, but the last release is v${latest}. Set it back to ${latest}: the release workflow changes the version itself.`);
  }
  const finish = published !== undefined && !published.includes(`v${latest}`);
  const base = finish ? baseOf(latest) : latest;
  const end = finish ? `v${latest}` : 'HEAD';
  const commits = readCommits(base, end);
  const next = nextVersion(base, commits, readBreaking(base, end).length > 0);
  return { base, commits, finish, ...next, version: finish ? latest : next.version };
}

const writeNotes = (file: string, version: string, base: string, notes: string, { repo }: Config) =>
  writeFileSync(file, releaseBody(notes, { base, version, repo }));

function prepare(version: string, notesFile: string) {
  const config = readConfig();
  const planned = plan();
  if (planned.version !== version) {
    throw new Error(`These commits make ${planned.version}, not ${version}: main has changed since the plan. Run the workflow again.`);
  }
  const { base, commits } = planned;
  const notes = notesFor(commits, config.name);
  const manifest = readFileSync('package.json', 'utf8');
  writeFileSync('package.json', manifest.replace(`"version": "${base}"`, `"version": "${version}"`));
  if (config.newsFile && hasNews(commits)) {
    writeFileSync(config.newsFile, withNewsVersion(readFileSync(config.newsFile, 'utf8'), version));
  }
  if (existsSync('CHANGELOG.md')) {
    const date = new Date().toISOString().slice(0, 10);
    const changelog = readFileSync('CHANGELOG.md', 'utf8');
    writeFileSync('CHANGELOG.md', addToChangelog(changelog, { version, base, date, notes, repo: config.repo }));
  }
  writeNotes(notesFile, version, base, notes, config);
}

/** The news module's text, naming version. */
export function withNewsVersion(module: string, version: string): string {
  const line = /(?<=^export const NEWS_VERSION = ')\d+\.\d+\.\d+(?=';$)/m;
  if (!line.test(module)) throw new Error("The newsFile in config.json has no line \"export const NEWS_VERSION = 'X.Y.Z';\".");
  return module.replace(line, version);
}

/** What a manifest lets the extension reach, in an order that doesn't matter. */
function access(manifest: any): Record<string, unknown> {
  const sorted = (list: unknown[] = []) => list.map((each) => JSON.stringify(each)).sort();
  const scripts = (manifest.content_scripts ?? []).map(({ js, css, run_at, ...reach }: any) =>
    Object.fromEntries(Object.entries(reach).sort().map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value])),
  );
  return {
    permissions: sorted(manifest.permissions),
    optional_permissions: sorted(manifest.optional_permissions),
    host_permissions: sorted(manifest.host_permissions),
    optional_host_permissions: sorted(manifest.optional_host_permissions),
    content_scripts: sorted(scripts),
    data_collection_permissions: manifest.browser_specific_settings?.gecko?.data_collection_permissions ?? null,
  };
}

/** What the new manifest can reach that the released one couldn't, or no longer can. */
export function accessChanges(released: unknown, built: unknown): string[] {
  const [before, after] = [access(released), access(built)];
  return Object.keys(after)
    .filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .map((key) => `${key} was ${JSON.stringify(before[key])} and becomes ${JSON.stringify(after[key])}`);
}

function approvalReasons(version: string, released: string, built: string): string[] {
  const base = baseOf(version);
  const reasons = readBreaking(base, 'HEAD').map(({ hash, subject }) => `${hash.slice(0, 7)} says it breaks something: ${subject}`);
  if (reasons.length === 0 && version.split('.')[0] !== base.split('.')[0]) reasons.push(`${version} is a major version after ${base}`);
  for (const browser of ['chrome', 'firefox']) {
    const [before, after] = [released, built].map((directory) => JSON.parse(readFileSync(join(directory, browser, 'manifest.json'), 'utf8')));
    reasons.push(...accessChanges(before, after).map((change) => `In the ${browser} package, ${change}`));
  }
  return reasons;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version = '', ...paths] = process.argv.slice(2);
  try {
    if (command === 'plan') {
      const published = process.env.PUBLISHED?.split('\n').filter(Boolean);
      if (!published?.length) throw new Error('Set PUBLISHED to the tags that have a GitHub Release, one per line.');
      const { base, version: next, bump, finish } = plan(published);
      console.log(`base=${base}\nversion=${next}\nbump=${bump}\nfinish=${finish}`);
    } else if (!VERSION.test(version)) {
      throw new Error('Usage: release.ts plan | prepare VERSION FILE | notes VERSION FILE | base VERSION | approval VERSION RELEASED BUILT');
    } else if (command === 'prepare' && paths[0]) {
      prepare(version, paths[0]);
    } else if (command === 'notes' && paths[0]) {
      const config = readConfig();
      const base = baseOf(version);
      writeNotes(paths[0], version, base, notesFor(readCommits(base, `v${version}`), config.name), config);
    } else if (command === 'base') {
      console.log(baseOf(version));
    } else if (command === 'approval' && paths[0] && paths[1]) {
      for (const reason of approvalReasons(version, paths[0], paths[1])) console.log(`- ${reason}`);
    } else {
      throw new Error(`Unknown command ${command}, or a path is missing.`);
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
