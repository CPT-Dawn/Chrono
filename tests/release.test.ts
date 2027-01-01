import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addToChangelog, compareVersions, nextVersion, notesFor, readConfig, releaseBody } from '../scripts/release/release';
import { attempt, firefoxNotes, firefoxToken, type Http, type Release, sendToChrome, sendToFirefox } from '../scripts/release/stores';

const SCRIPT = fileURLToPath(new URL('../scripts/release/release.ts', import.meta.url));
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const commit = (subject: string, body = '') => ({ hash: '', subject, body });

describe('the next version', () => {
  it.each([
    ['a fix', [commit('fix(panel): stop a stall')], '3.1.2', 'patch'],
    ['a library update', [commit('chore(deps): bump wxt')], '3.1.2', 'patch'],
    ['a feature', [commit('fix: a'), commit('feat(popup): b')], '3.2.0', 'minor'],
    ['a breaking change', [commit('feat!: drop old browsers'), commit('feat: b')], '4.0.0', 'major'],
    ['a breaking footer', [commit('fix: c', 'Why.\n\nBREAKING CHANGE: settings reset')], '4.0.0', 'major'],
    ['nothing that says', [commit('Tidy up')], '3.1.2', 'patch'],
  ])('after %s', (_, commits, version, bump) => {
    expect(nextVersion('3.1.1', commits)).toEqual({ version, bump });
  });

  it('compares versions by number', () => {
    expect(compareVersions('3.10.0', '3.9.1')).toBeGreaterThan(0);
    expect(compareVersions('3.1.1', '3.1.1')).toBe(0);
  });
});

describe('the notes', () => {
  it('sort what a user notices, and leave out the rest', () => {
    const commits = [
      commit('feat(popup): add a timer (#12)'),
      commit('fix: stop a stall'),
      commit('ci: pin actions'),
      commit('chore(deps): bump vite from 7.1.0 to 7.2.0 (#13)'),
      commit('fix(deps): patch what the daily audit found'),
    ];
    expect(notesFor(commits, 'App')).toBe(
      '### Added\n\n- Add a timer.\n\n### Changed\n\n- Updated the libraries App is built with.\n\n### Fixed\n\n- Stop a stall.',
    );
  });

  it('say so when there is nothing to notice', () => {
    expect(notesFor([commit('refactor: move a file')], 'App')).toContain('Internal changes only');
  });

  it('notify nobody a commit names', () => {
    expect(notesFor([commit('fix: thank @someone')], 'App')).toContain('- Thank `@someone`.');
  });

  it('go into a changelog above the last release, with a compare link', () => {
    const changelog = '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0\n';
    expect(addToChangelog(changelog, { version: '1.0.1', base: '1.0.0', date: '2026-02-03', notes: '### Fixed\n\n- $& stays.', repo: 'o/r' })).toBe(
      '# Changelog\n\n## [1.0.1] - 2026-02-03\n\n### Fixed\n\n- $& stays.\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n' +
        '[1.0.1]: https://github.com/o/r/compare/v1.0.0...v1.0.1\n[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0\n',
    );
  });
});

describe('release.ts on a repo', () => {
  let repo = '';
  // The signing and hooks of whoever runs this stay out of it.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo, encoding: 'utf8', env });
  const release = (...args: string[]) => execFileSync('node', ['--experimental-strip-types', '--no-warnings', SCRIPT, ...args], { cwd: repo, encoding: 'utf8', stdio: 'pipe' });
  const change = (path: string, text: string, message: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
    git('add', '-A');
    git('commit', '-q', '-m', message);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'release-'));
    git('init', '-q');
    change('src/a.ts', '1', 'feat: begin');
    change('package.json', '{\n  "name": "app",\n  "version": "1.2.3"\n}\n', 'chore(release): 1.2.3');
    git('tag', 'v1.2.3');
  });
  afterEach(() => rmSync(repo, { recursive: true }));

  it('counts only commits that touch what ships', () => {
    change('docs/a.md', '1', 'feat(docs): a page');
    change('src/a.ts', '2', 'fix: a stall');
    expect(release('plan')).toBe('base=1.2.3\nversion=1.2.4\nbump=patch\n');
  });

  it('forgets a feature that was taken out again', () => {
    change('src/a.ts', '2', 'feat: a gap between videos');
    change('bun.lock', '2', 'chore(deps): bump things');
    change('src/a.ts', '1', 'revert: drop the gap');
    expect(release('plan')).toContain('version=1.2.4');
    change('src/b.ts', '1', 'fix: a stall');
    release('prepare', '1.2.4', 'notes.md');
    const notes = readFileSync(join(repo, 'notes.md'), 'utf8');
    expect(notes).toContain('- A stall.');
    expect(notes).toContain('Updated the libraries');
    expect(notes).not.toContain('gap');
  });

  it("forgets a commit that git's or GitHub's own revert names", () => {
    change('src/b.ts', '1', 'fix: a stall');
    change('src/a.ts', '2', 'feat: a gap');
    git('revert', '--no-edit', 'HEAD');
    change('src/c.ts', '1', 'feat: a timer (#7)');
    change('src/c.ts', '', 'Revert "feat: a timer" (#8)\n\nReverts o/r#7');
    expect(release('plan')).toContain('version=1.2.4');
  });

  it('writes the version and keeps a commit message from running anything', () => {
    change('src/a.ts', '2', 'feat: print $(touch owned) `touch owned` "; touch owned');
    release('prepare', '1.3.0', 'notes.md');
    expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version).toBe('1.3.0');
    expect(readFileSync(join(repo, 'notes.md'), 'utf8')).toContain('$(touch owned)');
    expect(git('status', '--porcelain')).toBe(' M package.json\n?? notes.md\n');
  });

  it('refuses a version the commits no longer make', () => {
    change('src/a.ts', '2', 'feat!: start over');
    expect(() => release('prepare', '1.2.4', 'notes.md')).toThrow(/make 2\.0\.0, not 1\.2\.4/);
  });

  it('refuses a version someone changed by hand', () => {
    change('package.json', '{ "name": "app", "version": "1.3.0" }', 'chore: bump');
    expect(() => release('plan')).toThrow(/Set it back to 1\.2\.3/);
  });
});

/** Answers each request with the next reply of its "METHOD path", and keeps what was asked. */
function store(replies: Record<string, unknown[]>) {
  const asked: { key: string; init: RequestInit }[] = [];
  const http: Http = async (url, init = {}) => {
    const key = `${init.method ?? 'GET'} ${new URL(url).pathname}`;
    asked.push({ key, init });
    const list = replies[key];
    if (!list?.length) throw new Error(`unexpected ${key}`);
    const reply = list.length > 1 ? list.shift() : list[0];
    return reply instanceof Response ? reply : Response.json(reply);
  };
  return { http, asked, keys: () => asked.map(({ key }) => key) };
}
const noWait = async () => {};
const config = { name: 'App', repo: 'o/r', chromeId: 'abc', firefoxId: 'app@example.com', reviewerNotes: 'Run bun.' };
const release: Release = {
  version: '1.3.0',
  config,
  chromeZip: new Blob(['chrome']),
  firefoxZip: new Blob(['firefox']),
  sourcesZip: new Blob(['sources']),
  notes: releaseBody('### Added\n\n- A timer.', { base: '1.2.3', version: '1.3.0', repo: 'o/r' }),
  resend: false,
};

describe('the Chrome Web Store', () => {
  const access = { token: 't', publisherId: 'p' };
  const item = '/v2/publishers/p/items/abc';
  const at = (crxVersion: string, state = 'PUBLISHED') => ({ state, distributionChannels: [{ crxVersion }] });
  const send = (shop: ReturnType<typeof store>, changes: Partial<Release> = {}) => sendToChrome({ ...release, ...changes }, access, shop.http, noWait);

  it('gets a newer version, and waits for its upload before publishing', async () => {
    const shop = store({
      [`GET ${item}:fetchStatus`]: [{ publishedItemRevisionStatus: at('1.2.3') }, { lastAsyncUploadState: 'IN_PROGRESS' }, { lastAsyncUploadState: 'SUCCEEDED' }],
      [`POST /upload${item}:upload`]: [{ uploadState: 'IN_PROGRESS' }],
      [`POST ${item}:publish`]: [{ state: 'PENDING_REVIEW' }],
    });
    expect(await send(shop)).toMatchObject({ ok: true, text: '1.3.0 was sent for review.' });
    expect(shop.keys().at(-1)).toBe(`POST ${item}:publish`);
  });

  it.each([
    ['live', { publishedItemRevisionStatus: at('1.3.0') }, true],
    ['in review', { submittedItemRevisionStatus: at('1.3.0', 'PENDING_REVIEW') }, true],
    ['rejected', { submittedItemRevisionStatus: at('1.3.0', 'REJECTED') }, false],
    ['under a warning', { warned: true }, false],
  ])('gets nothing when the version is %s', async (_, status, ok) => {
    const shop = store({ [`GET ${item}:fetchStatus`]: [status] });
    expect((await send(shop)).ok).toBe(ok);
    expect(shop.asked).toHaveLength(1);
  });

  it('gets a rejected version again when asked', async () => {
    const shop = store({
      [`GET ${item}:fetchStatus`]: [{ submittedItemRevisionStatus: at('1.3.0', 'REJECTED') }],
      [`POST /upload${item}:upload`]: [{ uploadState: 'SUCCEEDED' }],
      [`POST ${item}:publish`]: [{}],
    });
    expect((await send(shop, { resend: true })).ok).toBe(true);
  });

  it('drops an older version from its review queue first', async () => {
    const shop = store({
      [`GET ${item}:fetchStatus`]: [{ submittedItemRevisionStatus: at('1.2.9', 'PENDING_REVIEW') }],
      [`POST ${item}:cancelSubmission`]: [{}],
      [`POST /upload${item}:upload`]: [{ uploadState: 'SUCCEEDED' }],
      [`POST ${item}:publish`]: [{}],
    });
    await send(shop);
    expect(shop.keys()[1]).toBe(`POST ${item}:cancelSubmission`);
  });
});

describe('Firefox Add-ons', () => {
  const access = { issuer: 'user:1', secret: 's' };
  const api = '/api/v5/addons';
  const versions = `${api}/addon/app%40example.com/versions/`;
  const missing = () => new Response('{"detail":"Not found."}', { status: 404 });
  const send = (shop: ReturnType<typeof store>) => sendToFirefox(release, access, shop.http, noWait);

  it('gets the package, its source and the notes for its reviewers', async () => {
    const shop = store({
      [`GET ${versions}v1.3.0/`]: [missing()],
      [`POST ${api}/upload/`]: [{ uuid: 'u', processed: false }],
      [`GET ${api}/upload/u/`]: [{ uuid: 'u', processed: false }, { uuid: 'u', processed: true, valid: true }],
      [`POST ${versions}`]: [{ id: 9 }],
      [`PATCH ${versions}9/`]: [{}],
    });
    expect(await send(shop)).toMatchObject({ ok: true, text: '1.3.0 was sent for review.' });
    const form = shop.asked.find(({ key }) => key === `POST ${versions}`)!.init.body as FormData;
    expect(form.get('upload')).toBe('u');
    expect(await (form.get('source') as File).text()).toBe('sources');
    expect(form.get('approval_notes')).toBe('Run bun.');
    expect(JSON.parse(shop.asked.at(-1)!.init.body as string)).toEqual({ release_notes: { 'en-US': 'Added:\n\n- A timer.' } });
  });

  it.each([
    ['public', true],
    ['unreviewed', true],
    ['disabled', false],
  ])('gets nothing when the version is %s', async (status, ok) => {
    const shop = store({ [`GET ${versions}v1.3.0/`]: [{ file: { status } }] });
    expect((await send(shop)).ok).toBe(ok);
    expect(shop.asked).toHaveLength(1);
  });

  it('reports why a package is not valid, and submits nothing', async () => {
    const shop = store({
      [`GET ${versions}v1.3.0/`]: [missing()],
      [`POST ${api}/upload/`]: [{ uuid: 'u', processed: true, valid: false, validation: { messages: [{ type: 'error', message: 'Bad manifest' }] } }],
    });
    expect(await send(shop)).toMatchObject({ ok: false, text: expect.stringContaining('Bad manifest') });
  });

  it('signs a token that lives for under five minutes', () => {
    const [, payload = ''] = firefoxToken('user:1', 's', 1_000_000).split('.');
    expect(JSON.parse(atob(payload))).toMatchObject({ iss: 'user:1', iat: 1000, exp: 1120 });
  });

  it('shows its visitors no notes that were written for GitHub', () => {
    expect(firefoxNotes('The zips below are for building from source.')).toBeNull();
  });
});

describe('a store', () => {
  it('without credentials is skipped, and says what is missing', async () => {
    const outcome = await attempt('Firefox Add-ons', ['AMO_JWT_SECRET'], () => Promise.reject(new Error('called')));
    expect(outcome).toMatchObject({ ok: true, text: expect.stringContaining('AMO_JWT_SECRET') });
  });

  it('that fails is reported instead of stopping the other', async () => {
    expect(await attempt('Chrome Web Store', [], () => Promise.reject(new Error('503')))).toMatchObject({ ok: false, text: expect.stringContaining('503') });
  });
});

describe('the release setup', () => {
  const config = readConfig();
  const workflow = read('.github/workflows/release.yml');

  it('names the add-on the manifest declares, and a reviewer note AMO accepts', () => {
    expect(read('wxt.config.ts')).toContain(`id: '${config.firefoxId}'`);
    expect(read('README.md')).toContain(config.chromeId);
    expect(config.reviewerNotes.length).toBeLessThanOrEqual(3000);
    expect(config.reviewerNotes).toContain(JSON.parse(read('package.json')).packageManager.replace('bun@', 'Bun '));
  });

  it('pins every action to a commit, with its version alongside', () => {
    const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)].map((match) => match[1]!).filter((action) => !action.startsWith('./'));
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
  });

  // Each job's text, by its id.
  const jobs: Record<string, string> = Object.fromEntries([...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)].map(([, id, text]) => [id, text!]));

  it('builds and runs dependencies only where nothing can be written and no secret is', () => {
    for (const [id, text] of Object.entries(jobs)) {
      if (!text.includes('bun install')) continue;
      expect(text, id).toContain('permissions:\n      contents: read\n');
      expect(text, id).not.toMatch(/: write|secrets\.|environment:/);
    }
    expect(Object.entries(jobs).filter(([, text]) => text.includes('bun install')).map(([id]) => id)).toEqual(['plan', 'build']);
  });

  it('gives the store keys to the last job alone, in the environment limited to main', () => {
    expect(Object.entries(jobs).filter(([, text]) => text.includes('secrets.')).map(([id]) => id)).toEqual(['stores']);
    expect(jobs.stores).toContain('environment: stores\n');
    expect(jobs['approve-major']).toContain('environment: major-release\n');
  });

  it('checks and builds the release commit, not main', () => {
    const ci = read('.github/workflows/ci.yml');
    const count = (text: string, part: string) => text.split(part).length - 1;
    expect(jobs.checks).toContain('sha: ${{ needs.prepare.outputs.sha }}');
    for (const [text, sha] of [[ci, 'inputs.sha'], [jobs.build!, 'needs.prepare.outputs.sha']] as const) {
      const checkouts = count(text, 'uses: actions/checkout@');
      expect(checkouts).toBeGreaterThan(0);
      expect(count(text, `ref: \${{ ${sha} && 'release-next' || '' }}`)).toBe(checkouts);
      expect(count(text, 'run: test "$(git rev-parse HEAD)" = "$SHA"')).toBe(checkouts);
    }
  });

  it('attests the packages before it tags, and tags before it publishes', () => {
    const order = ['uses: actions/attest@', 'git push --atomic', 'gh release create'].map((step) => jobs.publish!.indexOf(step));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('builds with the Node.js version CI tests', () => {
    const nodes = (text: string) => new Set([...text.matchAll(/node-version: (\S+)/g)].map((match) => match[1]));
    expect(nodes(workflow)).toEqual(nodes(read('.github/workflows/ci.yml')));
  });
});
