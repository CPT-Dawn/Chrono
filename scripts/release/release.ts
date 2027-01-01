/**
 * Works out the next release from git and writes its version and notes. The
 * same file serves Chrono, Reels Flow and Shorts Flow: what differs between
 * them is in config.json. Used by .github/workflows/release.yml.
 *
 *   plan
 *     Prints base=, version=, bump= and finish= for GITHUB_OUTPUT. base is the
 *     last version with a GitHub Release. When a newer one is tagged without
 *     one, finish=true and version is that tag's, if the run that tagged it
 *     stopped halfway or nothing has changed since. Otherwise a newer version
 *     takes over its changes.
 *   prepare VERSION NOTES_FILE
 *     Puts VERSION in package.json, CHANGELOG.md (if the repo keeps one) and
 *     the extension's news version (if it has one), and the GitHub Release's
 *     text in NOTES_FILE. Refuses a VERSION these commits don't make.
 *   notes VERSION NOTES_FILE
 *     Only the text, for a version that is tagged already.
 *   base VERSION
 *     Prints the version with a GitHub Release that VERSION follows.
 *   approval VERSION RELEASED BUILT
 *     Prints why the owner has to approve HEAD as VERSION, or nothing. Each
 *     directory holds the last and the new packages, unzipped, in chrome/ and
 *     firefox/.
 *
 * It reads the tags from git, and the releases and runs from GitHub with gh,
 * which needs GH_TOKEN with read access to contents, actions and statuses. It
 * needs no installed package, because the jobs that run it can write to the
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
  /** It changes only package.json or bun.lock, so nothing but its library updates is in the extension. */
  outside?: boolean;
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
const CODE = [...SOURCE, 'patches'];
const SHIPPED = [...CODE, 'package.json', 'bun.lock'];
/** Ends the part of a GitHub Release's text that Firefox Add-ons gets too. */
export const NOTES_END = '<!-- end of notes -->';
/** The commit status release.yml sets just before it publishes a release. It stays when the release is deleted. */
const PUBLISHED_STATUS = 'Published';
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
  /[\w)]!(\([^)\n]*\))?:/.test(message) || /\bBREAKING\b/.test(message) || /\bbreaking(?:[ -]changes?\b|[*_]*:)/i.test(message);

const isBreaking = ({ subject, body }: Commit) => marksBreaking(`${subject}\n${body}`);

/** A breaking change makes a major release, a feature a minor one, the rest a patch. */
export function nextVersion(base: string, commits: Commit[], breaking: boolean): { version: string; bump: Bump } {
  const [major, minor, patch] = base.split('.').map(Number) as [number, number, number];
  if (breaking) return { version: `${major + 1}.0.0`, bump: 'major' };
  if (commits.some((commit) => entriesOf(commit).some(({ feature }) => feature))) {
    return { version: `${major}.${minor + 1}.0`, bump: 'minor' };
  }
  return { version: `${major}.${minor}.${patch + 1}`, bump: 'patch' };
}

/** Scopes of work on the repo itself, which users get nothing from. Only the first word counts, as in "test-pages". */
const INTERNAL = new Set(
  'agents audit bench build bun changelog ci dev docs e2e github harness lint readme reference release repo scorecard scripts spec store test tests tooling tools'.split(' '),
);
const isInternal = (scope: string) => scope.split(/[,/\s]+/).every((part) => INTERNAL.has(part.split('-')[0]!));

/** One line of the notes. */
interface Entry {
  section: 'Added' | 'Changed' | 'Fixed' | 'Libraries';
  text: string;
  breaking: boolean;
  /** It adds a feature, which makes a minor release. */
  feature: boolean;
}

/** The message that 'Revert "..."' and 'Reapply "..."' quote, and whether its change is in after them. */
function unquote(subject: string): { quoted: string; holds: boolean } {
  let [quoted, holds] = [subject, true];
  for (let match; (match = /^(Revert|Reapply) "(.+)"(?: \(#\d+\))?$/.exec(quoted)); quoted = match[2]!) {
    if (match[1] === 'Revert') holds = !holds;
  }
  return { quoted, holds };
}

/** What a message's first line brings users, or null when that is nothing. */
function entryOf(line: string): Entry | null {
  const { quoted, holds } = unquote(line);
  const { type, scope, text = quoted } = SUBJECT.exec(quoted)?.groups ?? {};
  const breaking = marksBreaking(line);
  if (scope?.startsWith('deps')) return { section: 'Libraries', text, breaking, feature: false };
  if ((type !== 'feat' && type !== 'fix' && type !== 'perf') || (scope && isInternal(scope))) return null;
  if (!holds) return { section: 'Changed', text: `Undone: ${text}`, breaking, feature: false };
  const section = type === 'feat' ? 'Added' : type === 'fix' ? 'Fixed' : 'Changed';
  return { section, text, breaking, feature: type === 'feat' };
}

/** What a squash lists in its body, one commit a line, without what a later line takes back. */
function squashedEntries({ body }: Commit): Entry[] {
  const last = new Map<string, Entry | null>();
  for (const line of body.split('\n').map((text) => text.replace(/^[*-] /, '').trim())) {
    const { quoted, holds } = unquote(line);
    if (holds || last.has(quoted)) last.set(quoted, holds ? entryOf(quoted) : null);
  }
  return [...last.values()].filter((entry) => entry !== null);
}

/**
 * What a commit brings users. Its subject speaks for it. The commits a squash
 * lists in its body count where the subject says nothing to users, and a
 * feature among them counts under any other subject than a feature's. Git
 * doesn't say which files each of those changed, so only their scopes tell
 * what is internal.
 */
function entriesOf(commit: Commit): Entry[] {
  const ships = (entry: Entry | null): entry is Entry => entry !== null && (!commit.outside || entry.section === 'Libraries');
  const [subject] = [entryOf(commit.subject)].filter(ships);
  const squashed = squashedEntries(commit).filter(ships);
  const breaking = isBreaking(commit);
  if (subject && subject.section !== 'Libraries') {
    return [{ ...subject, breaking }, ...(subject.feature ? [] : squashed.filter(({ feature }) => feature))];
  }
  const entries = subject ? [subject, ...squashed] : squashed;
  if (breaking && !entries.some((entry) => entry.breaking)) {
    entries.unshift({ section: 'Changed', text: SUBJECT.exec(commit.subject)?.groups?.text ?? commit.subject, breaking, feature: false });
  }
  return entries;
}

/** Whether these commits bring users something new or fixed, and not only library updates. */
export const hasNews = (commits: Commit[]) => commits.some((commit) => entriesOf(commit).some(({ section }) => section !== 'Libraries'));

/** The changelog entry for these commits, in Keep a Changelog's sections. */
export function notesFor(commits: Commit[], name: string): string {
  const sections: Record<'Added' | 'Changed' | 'Fixed', string[]> = { Added: [], Changed: [], Fixed: [] };
  let libraries = false;
  for (const { section, text, breaking } of commits.flatMap(entriesOf)) {
    if (section === 'Libraries' && !breaking) libraries = true;
    else sections[section === 'Libraries' ? 'Changed' : section].push(`- ${breaking ? '**Breaking:** ' : ''}${sentence(text)}`);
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

/** CHANGELOG.md with an entry for version above its newest one, latest, and a link that compares it with base. */
export function addToChangelog(
  changelog: string,
  entry: { version: string; base: string; latest: string; date: string; notes: string; repo: string },
): string {
  const { version, base, latest, date, notes, repo } = entry;
  const heading = `## [${latest}]`;
  const link = `[${latest}]: `;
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

const read = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
const git = (...args: string[]) => read('git', args);
const gh = (...args: string[]) => read('gh', args);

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

/**
 * The commits, newest first, whose changes are still in. One that takes another
 * back whole, by hash or by pull request, undoes what that one did: so the
 * revert of a revert puts the first commit back, under the later one's hash.
 */
export function withoutReverted(commits: Commit[]): Commit[] {
  const did = new Map<Commit, { added: Commit[]; removed: Commit[] }>();
  const live = new Map<string, Commit>(); // by the hash each was first made under
  for (const commit of [...commits].reverse()) {
    const targets = [...commit.body.matchAll(/^(?:This reverts commit ([0-9a-f]{7,40})|Reverts [\w./-]*#(\d+))\.?$/gm)].flatMap(([, hash, pull]) =>
      [...did.keys()].filter((other) => (hash ? other.hash.startsWith(hash) : other.subject.endsWith(`(#${pull})`))),
    );
    const removed = targets.flatMap((target) => did.get(target)!.added);
    const added = targets.length > 0 ? targets.flatMap((target) => did.get(target)!.removed) : [commit];
    did.set(commit, { added, removed });
    for (const { hash } of removed) live.delete(hash);
    for (const each of added) {
      live.delete(each.hash);
      live.set(each.hash, { ...each, hash: commit.hash });
    }
  }
  return [...live.values()].reverse();
}

/** The commits from base to end that the release's users get something from. */
function readCommits(base: string, end: string): Commit[] {
  const range = `v${base}..${end}`;
  const hashes = (within: string, paths: string[]) => new Set(log(within, paths).map(({ hash }) => hash));
  // Where the source was last the same as base's, every change to it before
  // came to nothing (a feature added and taken out again).
  const unchanged = (hash: string) => git('diff', '--name-only', `v${base}`, hash, '--', ...SOURCE) === '';
  const start = git('rev-list', '--first-parent', range).split('\n').filter(Boolean).find(unchanged) ?? `v${base}`;
  const undone = hashes(`v${base}..${start}`, SOURCE);
  const code = hashes(range, CODE);
  return withoutReverted(log(range, SHIPPED).map((commit) => ({ ...commit, outside: !code.has(commit.hash) }))).filter(
    (commit) => !undone.has(commit.hash) || entriesOf(commit).some(({ section }) => section === 'Libraries'),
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

/** The versions with a published GitHub Release. A draft is not one. */
function publishedVersions(): string[] {
  const releases: { tagName: string; isDraft: boolean }[] = JSON.parse(gh('release', 'list', '--limit', '1000', '--json', 'tagName,isDraft'));
  return releases.filter(({ isDraft }) => !isDraft).map(({ tagName }) => tagName.slice(1));
}

/** The published version that version follows, or the newest one. */
function baseOf(version?: string): string {
  const published = publishedVersions();
  const base = releasedVersions().find((each) => published.includes(each) && (!version || compareVersions(each, version) < 0));
  if (!base) throw new Error(`No GitHub Release${version ? ` before ${version}` : ''} is part of this branch. Fetch the tags, or release the first version by hand.`);
  return base;
}

/**
 * Whether the run that tagged version failed or was cancelled before it
 * published it. Only then is it sure that a missing release is missing by
 * accident: otherwise someone may have deleted it, for what is in it.
 *
 * release.yml puts CI's results on the commit just before it tags it, and they
 * link to that run.
 */
function stoppedBeforePublishing(version: string): boolean {
  const { repo } = readConfig();
  const sha = git('rev-parse', `v${version}^{commit}`).trim();
  const planned = git('rev-parse', `${sha}^`).trim();
  const statuses = gh('api', `repos/${repo}/commits/${sha}/statuses?per_page=100`, '--paginate', '--jq', '.[] | [.context, .target_url // ""] | @tsv')
    .split('\n')
    .map((line) => line.split('\t'));
  if (statuses.some(([context]) => context === PUBLISHED_STATUS)) return false;
  const runs = new Set(statuses.map(([, url = '']) => /\/actions\/runs\/(\d+)\//.exec(url)?.[1]).filter((id) => id !== undefined));
  return [...runs].some((id) => {
    // This run, started again after it stopped.
    if (id === process.env.GITHUB_RUN_ID) return true;
    const run = JSON.parse(gh('api', `repos/${repo}/actions/runs/${id}`));
    return (
      run.path.split('@')[0] === '.github/workflows/release.yml' &&
      run.head_branch === 'main' &&
      run.head_sha === planned &&
      ['failure', 'cancelled', 'timed_out'].includes(run.conclusion)
    );
  });
}

function plan() {
  const [latest] = releasedVersions();
  if (!latest) throw new Error('No vX.Y.Z tag is part of this branch. Fetch the tags, or release the first version by hand.');
  const current = JSON.parse(readFileSync('package.json', 'utf8')).version;
  if (current !== latest) {
    throw new Error(`package.json says ${current}, but the last release is v${latest}. Set it back to ${latest}: the release workflow changes the version itself.`);
  }
  const base = baseOf();
  const finish = base !== latest && (stoppedBeforePublishing(latest) || readCommits(latest, 'HEAD').length === 0);
  const end = finish ? `v${latest}` : 'HEAD';
  const commits = readCommits(base, end);
  const next = nextVersion(base, commits, readBreaking(base, end).length > 0);
  if (finish) next.version = latest;
  // latest is taken, by a tag without a release.
  else if (compareVersions(next.version, latest) <= 0) next.version = nextVersion(latest, [], false).version;
  return { base, latest, commits, finish, ...next };
}

const writeNotes = (file: string, version: string, base: string, notes: string, { repo }: Config) =>
  writeFileSync(file, releaseBody(notes, { base, version, repo }));

function prepare(version: string, notesFile: string) {
  const config = readConfig();
  const planned = plan();
  if (planned.version !== version) {
    throw new Error(`These commits make ${planned.version}, not ${version}: main has changed since the plan. Run the workflow again.`);
  }
  const { base, latest, commits } = planned;
  const notes = notesFor(commits, config.name);
  const manifest = readFileSync('package.json', 'utf8');
  writeFileSync('package.json', manifest.replace(`"version": "${latest}"`, `"version": "${version}"`));
  if (config.newsFile && hasNews(commits)) {
    writeFileSync(config.newsFile, withNewsVersion(readFileSync(config.newsFile, 'utf8'), version));
  }
  if (existsSync('CHANGELOG.md')) {
    const date = new Date().toISOString().slice(0, 10);
    const changelog = readFileSync('CHANGELOG.md', 'utf8');
    writeFileSync('CHANGELOG.md', addToChangelog(changelog, { version, base, latest, date, notes, repo: config.repo }));
  }
  writeNotes(notesFile, version, base, notes, config);
}

/** The news module's text, naming version. */
export function withNewsVersion(module: string, version: string): string {
  const line = /(?<=^export const NEWS_VERSION = ')\d+\.\d+\.\d+(?=';$)/m;
  if (!line.test(module)) throw new Error("The newsFile in config.json has no line \"export const NEWS_VERSION = 'X.Y.Z';\".");
  return module.replace(line, version);
}

/** What a manifest lets the extension reach, who can reach it, and the browsers it runs in, in an order that doesn't matter. */
function access(manifest: any): Record<string, unknown> {
  const sorted = (list: unknown[] = []) => list.map((each) => JSON.stringify(each)).sort();
  const inOrder = (object: object) =>
    Object.fromEntries(Object.entries(object).sort().map(([key, value]) => [key, Array.isArray(value) ? [...value].sort() : value]));
  const scripts = (manifest.content_scripts ?? []).map(({ js, css, run_at, ...reach }: any) => inOrder(reach));
  const { gecko, gecko_android: android } = manifest.browser_specific_settings ?? {};
  return {
    permissions: sorted(manifest.permissions),
    optional_permissions: sorted(manifest.optional_permissions),
    host_permissions: sorted(manifest.host_permissions),
    optional_host_permissions: sorted(manifest.optional_host_permissions),
    content_scripts: sorted(scripts),
    // Which pages, extensions and apps can reach the extension.
    externally_connectable: manifest.externally_connectable ? inOrder(manifest.externally_connectable) : null,
    web_accessible_resources: sorted((manifest.web_accessible_resources ?? []).map(inOrder)),
    data_collection_permissions: gecko?.data_collection_permissions ?? null,
    minimum_chrome_version: manifest.minimum_chrome_version ?? null,
    firefox_versions: inOrder({ min: gecko?.strict_min_version, max: gecko?.strict_max_version, android }),
  };
}

/** What of that differs between the released manifest and the new one. */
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
  const published = publishedVersions();
  for (const tagged of releasedVersions()) {
    if (compareVersions(tagged, base) <= 0 || compareVersions(tagged, version) > 0 || published.includes(tagged) || stoppedBeforePublishing(tagged)) continue;
    reasons.push(
      tagged === version
        ? `v${tagged} is tagged but has no GitHub Release, and its run didn't stop before publishing one. If you deleted it for a fault, don't approve: the next change to the extension asks to go out as a newer version instead`
        : `v${tagged} is tagged but has no GitHub Release, and its run didn't stop before publishing one. ${version} has all of its changes: approve if what was wrong with it is fixed`,
    );
  }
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
      const { base, version: next, bump, finish } = plan();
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
