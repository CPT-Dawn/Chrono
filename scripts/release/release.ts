/**
 * Works out the next release from git and writes its version and notes. The
 * same file serves Chrono, Reels Flow and Shorts Flow: what differs between
 * them is in config.json. Used by .github/workflows/release.yml.
 *
 *   bun scripts/release/release.ts plan
 *     Prints base=, version= and bump= for GITHUB_OUTPUT. Changes nothing.
 *   bun scripts/release/release.ts prepare VERSION NOTES_FILE
 *     Puts VERSION in package.json and CHANGELOG.md (if the repo keeps one) and
 *     the GitHub Release's text in NOTES_FILE. Refuses a VERSION that isn't the
 *     one these commits make.
 *
 * It needs no installed package, because the jobs that run it can write to the
 * repo. Commit messages are data here: git is run without a shell.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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

const isBreaking = ({ subject, body }: Commit) =>
  SUBJECT.exec(subject)?.groups?.breaking === '!' || /^BREAKING[ -]CHANGE: /m.test(body);

/** A breaking change makes a major release, a feature a minor one, the rest a patch. */
export function nextVersion(base: string, commits: Commit[]): { version: string; bump: Bump } {
  const [major, minor, patch] = base.split('.').map(Number) as [number, number, number];
  if (commits.some(isBreaking)) return { version: `${major + 1}.0.0`, bump: 'major' };
  if (commits.some(({ subject }) => SUBJECT.exec(subject)?.groups?.type === 'feat')) {
    return { version: `${major}.${minor + 1}.0`, bump: 'minor' };
  }
  return { version: `${major}.${minor}.${patch + 1}`, bump: 'patch' };
}

/** The changelog entry for these commits, in Keep a Changelog's sections. */
export function notesFor(commits: Commit[], name: string): string {
  const sections: Record<'Added' | 'Changed' | 'Fixed', string[]> = { Added: [], Changed: [], Fixed: [] };
  let libraries = false;
  for (const commit of commits) {
    const { type, scope, text } = SUBJECT.exec(commit.subject)?.groups ?? {};
    if (scope?.startsWith('deps')) {
      libraries = true;
      continue;
    }
    const section = type === 'feat' ? 'Added' : type === 'fix' ? 'Fixed' : type === 'perf' || isBreaking(commit) ? 'Changed' : null;
    if (section) sections[section].push(`- ${isBreaking(commit) ? '**Breaking:** ' : ''}${sentence(text ?? commit.subject)}`);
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

function log(range: string): Commit[] {
  return git('log', '--no-merges', '--format=%H%x1f%s%x1f%b%x1e', range, '--', ...SHIPPED)
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash = '', subject = '', body = ''] = record.split('\x1f');
      return { hash, subject, body };
    });
}

/** Leaves out each commit that a later one reverts, by hash or by pull request, and the revert. */
export function withoutReverted(commits: Commit[]): Commit[] {
  const gone = new Set<Commit>();
  for (const commit of commits) {
    if (gone.has(commit)) continue;
    const reverted = [...commit.body.matchAll(/^(?:This reverts commit ([0-9a-f]{7,40})|Reverts [\w./-]*#(\d+))/gm)].flatMap(([, hash, pull]) =>
      commits.filter((other) => (hash ? other.hash.startsWith(hash) : other.subject.endsWith(`(#${pull})`))),
    );
    if (reverted.length > 0) for (const each of [commit, ...reverted]) gone.add(each);
  }
  return commits.filter((commit) => !gone.has(commit));
}

/** The commits since base that the next release's users get something from. */
export function readCommits(base: string): Commit[] {
  // Where the source was last the same as base's, everything before came to
  // nothing (a feature added and taken out again). Only its library updates count.
  const unchanged = (hash: string) => git('diff', '--name-only', `v${base}`, hash, '--', ...SOURCE) === '';
  const start = git('rev-list', `v${base}..HEAD`).split('\n').filter(Boolean).find(unchanged) ?? `v${base}`;
  return withoutReverted([
    ...log(`${start}..HEAD`),
    ...log(`v${base}..${start}`).filter(({ subject }) => SUBJECT.exec(subject)?.groups?.scope?.startsWith('deps')),
  ]);
}

function plan() {
  const base = git('tag', '--list', 'v*', '--merged', 'HEAD', '--sort=-v:refname')
    .split('\n')
    .map((tag) => tag.slice(1))
    .find((version) => VERSION.test(version));
  if (!base) throw new Error('No vX.Y.Z tag is part of this branch. Fetch the tags, or release the first version by hand.');
  const current = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (current !== base) {
    throw new Error(`package.json says ${current}, but the last release is v${base}. Set it back to ${base}: the release workflow changes the version itself.`);
  }
  const commits = readCommits(base);
  return { base, commits, ...nextVersion(base, commits) };
}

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
  if (existsSync('CHANGELOG.md')) {
    const date = new Date().toISOString().slice(0, 10);
    const changelog = readFileSync('CHANGELOG.md', 'utf8');
    writeFileSync('CHANGELOG.md', addToChangelog(changelog, { version, base, date, notes, repo: config.repo }));
  }
  writeFileSync(notesFile, releaseBody(notes, { base, version, repo: config.repo }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, version, notesFile] = process.argv.slice(2);
  try {
    if (command === 'plan') {
      const { base, version: next, bump } = plan();
      console.log(`base=${base}\nversion=${next}\nbump=${bump}`);
    } else if (command === 'prepare' && version && notesFile) {
      prepare(version, notesFile);
    } else {
      throw new Error('Usage: release.ts plan | release.ts prepare VERSION NOTES_FILE');
    }
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
