import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accessChanges, addToChangelog, compareVersions, hasNews, marksBreaking, nextVersion, notesFor, readConfig, releaseBody, withNewsVersion } from '../scripts/release/release';
import { attempt, firefoxNotes, firefoxToken, type Http, main, type Release, type Run, sendToChrome, sendToFirefox } from '../scripts/release/stores';
import { makeRepo, newsFile, readRoot } from './release-repo';

const commit = (subject: string, body = '') => ({ hash: '', subject, body });

describe('the next version', () => {
  it.each([
    ['a fix', [commit('fix(panel): stop a stall')], '3.1.2', 'patch'],
    ['a library update', [commit('chore(deps): bump wxt')], '3.1.2', 'patch'],
    ['a feature', [commit('fix: a'), commit('feat(popup): b')], '3.2.0', 'minor'],
    ['nothing that says', [commit('Tidy up')], '3.1.2', 'patch'],
  ])('after %s', (_, commits, version, bump) => {
    expect(nextVersion('3.1.1', commits, false)).toEqual({ version, bump });
  });

  it('after anything that breaks is a major one', () => {
    expect(nextVersion('3.1.1', [commit('feat: b')], true)).toEqual({ version: '4.0.0', bump: 'major' });
  });

  it.each(['feat!: a', 'fix(panel)!: a', 'feat: a\n\n* feat!: b', 'Revert "feat!: a"', 'fix: a\n\nBREAKING CHANGE: b', 'fix: a\n\n  - BREAKING-CHANGE: b'])(
    'takes %j as breaking',
    (message) => expect(marksBreaking(message)).toBe(true),
  );

  it.each(['feat: a', 'fix: stop it! Now: b', 'chore: note\n\nNothing is breaking here'])('takes %j as not breaking', (message) =>
    expect(marksBreaking(message)).toBe(false),
  );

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

describe('news for users', () => {
  it.each([
    ['a feature', commit('feat: a timer'), true],
    ['a fix', commit('fix: a stall'), true],
    ['a library update', commit('fix(deps): patch vite'), false],
    ['an internal change', commit('refactor: move a file'), false],
  ])('%s', (_, each, news) => expect(hasNews([each, commit('chore(deps): bump wxt')])).toBe(news));

  it('needs the line it changes', () => {
    expect(withNewsVersion("// a\nexport const NEWS_VERSION = '1.0.0';\n", '1.1.0')).toBe("// a\nexport const NEWS_VERSION = '1.1.0';\n");
    expect(() => withNewsVersion('export const OTHER = 1;', '1.1.0')).toThrow(/NEWS_VERSION/);
  });
});

describe('what a manifest can reach', () => {
  const manifest = {
    version: '1.0.0',
    permissions: ['storage', 'alarms'],
    host_permissions: ['https://a.example/*'],
    content_scripts: [{ matches: ['https://a.example/*', 'https://b.example/*'], js: ['content-1.js'] }],
  };

  it('is the same in another order, version or file name', () => {
    const same = { ...manifest, version: '1.0.1', permissions: ['alarms', 'storage'], content_scripts: [{ js: ['content-2.js'], matches: ['https://b.example/*', 'https://a.example/*'] }] };
    expect(accessChanges(manifest, same)).toEqual([]);
  });

  it.each([
    ['permissions', { permissions: ['storage', 'alarms', 'tabs'] }],
    ['permissions', { permissions: ['storage'] }],
    ['optional_permissions', { optional_permissions: ['tabs'] }],
    ['host_permissions', { host_permissions: ['<all_urls>'] }],
    ['optional_host_permissions', { optional_host_permissions: ['<all_urls>'] }],
    ['content_scripts', { content_scripts: [{ matches: ['<all_urls>'], js: ['content-1.js'] }] }],
    ['content_scripts', { content_scripts: [{ ...manifest.content_scripts[0], all_frames: true }] }],
    ['data_collection_permissions', { browser_specific_settings: { gecko: { data_collection_permissions: { required: ['websiteActivity'] } } } }],
  ])('changes with %s', (key, change) => {
    const changes = accessChanges(manifest, { ...manifest, ...change });
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatch(new RegExp(`^${key} was`));
  });
});

describe('release.ts on a repo', () => {
  let repo: ReturnType<typeof makeRepo>;
  beforeEach(() => {
    repo = makeRepo();
  });
  afterEach(() => repo.remove());

  it('counts only commits that touch what ships', () => {
    repo.change('docs/a.md', '1', 'feat(docs): a page');
    repo.change('src/a.ts', '2', 'fix: a stall');
    expect(repo.release('plan')).toBe('base=1.2.3\nversion=1.2.4\nbump=patch\nfinish=false\n');
  });

  const merge = (title: string, body: string) => {
    repo.git('checkout', '-q', '-b', 'side');
    repo.change('src/side.ts', '1', 'feat: a timer');
    repo.git('checkout', '-q', 'main');
    repo.git('merge', '-q', '--no-ff', 'side', '-m', title, '-m', body);
  };
  it.each<[string, () => void]>([
    ['in a commit that ships', () => repo.change('src/a.ts', '2', 'feat!: start over')],
    ['in the body of a squash', () => repo.change('src/a.ts', '2', 'feat: a timer (#4)\n\n* feat: a timer\n\n* feat!: start over')],
    ['in a footer', () => repo.change('src/a.ts', '2', 'fix: a stall\n\nBREAKING CHANGE: settings reset')],
    ['only in package.json', () => repo.change('package.json', '{\n  "name": "app",\n  "version": "1.2.3",\n  "a": 1\n}\n', 'feat!: drop old browsers')],
    ['in a file that does not ship', () => repo.change('docs/a.md', '1', 'docs!: start over')],
    ["in a merge commit's title", () => merge('feat!: start over', '')],
    ["in a merge commit's body", () => merge('Merge pull request #4 from o/side', 'feat!: start over')],
    ['and reverted', () => {
      repo.change('src/a.ts', '2', 'feat!: start over');
      repo.git('revert', '--no-edit', 'HEAD');
    }],
    ['and reverted, and the revert reverted', () => {
      repo.change('src/a.ts', '2', 'feat!: start over');
      repo.git('revert', '--no-edit', 'HEAD');
      repo.git('revert', '--no-edit', 'HEAD');
    }],
    ['and reverted in part', () => {
      repo.change('src/a.ts', '2', 'feat!: start over (#5)');
      repo.change('src/b.ts', '2', 'fix: keep the settings (#6)\n\nReverts o/r#5 in part');
    }],
  ])('makes a major release of a breaking change %s', (_, commits) => {
    commits();
    expect(repo.release('plan')).toContain('version=2.0.0\nbump=major\n');
  });

  it('forgets a feature that was taken out again', () => {
    repo.change('src/a.ts', '2', 'feat: a gap between videos');
    repo.change('bun.lock', '2', 'chore(deps): bump things');
    repo.change('src/a.ts', '1', 'revert: drop the gap');
    expect(repo.release('plan')).toContain('version=1.2.4');
    repo.change('src/b.ts', '1', 'fix: a stall');
    repo.release('prepare', '1.2.4', 'notes.md');
    const notes = repo.read('notes.md');
    expect(notes).toContain('- A stall.');
    expect(notes).toContain('Updated the libraries');
    expect(notes).not.toContain('gap');
  });

  it("forgets a commit that git's or GitHub's own revert names", () => {
    repo.change('src/b.ts', '1', 'fix: a stall');
    repo.change('src/a.ts', '2', 'feat: a gap');
    repo.git('revert', '--no-edit', 'HEAD');
    repo.change('src/c.ts', '1', 'feat: a timer (#7)');
    repo.change('src/c.ts', '', 'Revert "feat: a timer" (#8)\n\nReverts o/r#7');
    expect(repo.release('plan')).toContain('version=1.2.4');
  });

  it('keeps a feature that was reverted in part', () => {
    repo.change('src/c.ts', '1', 'feat: a timer (#7)');
    repo.change('src/c.ts', '2', 'fix: no sound (#8)\n\nReverts o/r#7 in part');
    expect(repo.release('plan')).toContain('version=1.3.0');
  });

  it('keeps a library update whose changes to the source were taken out again', () => {
    repo.write('bun.lock', '2');
    repo.change('src/a.ts', '2', 'chore(deps): bump things');
    repo.change('src/a.ts', '1', 'revert: keep the old call');
    repo.release('prepare', '1.2.4', 'notes.md');
    expect(repo.read('notes.md')).toContain('Updated the libraries');
  });

  it('names a fix made in a patched library', () => {
    repo.change('patches/a.patch', '1', 'fix: stop a crash on odd titles');
    repo.release('prepare', '1.2.4', 'notes.md');
    expect(repo.read('notes.md')).toContain('### Fixed\n\n- Stop a crash on odd titles.');
  });

  it('writes the version and keeps a commit message from running anything', () => {
    repo.change('src/a.ts', '2', 'feat: print $(touch owned) `touch owned` "; touch owned');
    repo.release('prepare', '1.3.0', 'notes.md');
    expect(JSON.parse(repo.read('package.json')).version).toBe('1.3.0');
    expect(repo.read('notes.md')).toContain('$(touch owned)');
    expect(repo.git('status', '--porcelain')).toBe([' M package.json', ...(newsFile ? [` M ${newsFile}`] : []), '?? notes.md', ''].join('\n'));
  });

  it.runIf(newsFile)('moves the news version on for a fix, and not for libraries', () => {
    repo.change('bun.lock', '2', 'fix(deps): patch things');
    repo.release('prepare', '1.2.4', 'notes.md');
    expect(repo.read(newsFile!)).toContain("'1.2.0'");
    repo.git('checkout', '.');
    repo.change('src/a.ts', '2', 'fix: a stall');
    repo.release('prepare', '1.2.4', 'notes.md');
    expect(repo.read(newsFile!)).toContain("'1.2.4'");
  });

  it('refuses a version the commits no longer make', () => {
    repo.change('src/a.ts', '2', 'feat!: start over');
    expect(() => repo.release('prepare', '1.2.4', 'notes.md')).toThrow(/make 2\.0\.0, not 1\.2\.4/);
  });

  it('refuses a version someone changed by hand', () => {
    repo.change('package.json', '{ "name": "app", "version": "1.3.0" }', 'chore: bump');
    expect(() => repo.release('plan')).toThrow(/Set it back to 1\.2\.3/);
  });

  it('finishes a release that was tagged and never published, before anything newer', () => {
    repo.change('src/a.ts', '2', 'feat: a timer');
    repo.change('package.json', '{\n  "name": "app",\n  "version": "1.3.0"\n}\n', 'chore(release): 1.3.0');
    repo.git('tag', 'v1.3.0');
    repo.change('src/a.ts', '3', 'fix: a stall');
    expect(repo.release('plan')).toBe('base=1.2.3\nversion=1.3.0\nbump=minor\nfinish=true\n');
    repo.release('notes', '1.3.0', 'notes.md');
    expect(repo.read('notes.md')).toContain('- A timer.');
    expect(repo.read('notes.md')).not.toContain('stall');
    repo.env.PUBLISHED = 'v1.2.3\nv1.3.0';
    expect(repo.release('plan')).toBe('base=1.3.0\nversion=1.3.1\nbump=patch\nfinish=false\n');
  });

  it('finishes a release under the version it was tagged with', () => {
    repo.change('src/a.ts', '2', 'fix: a stall');
    repo.change('package.json', '{\n  "name": "app",\n  "version": "1.3.0"\n}\n', 'chore(release): 1.3.0');
    repo.git('tag', 'v1.3.0');
    expect(repo.release('plan')).toContain('version=1.3.0\n');
  });

  it('refuses to guess which releases are published', () => {
    repo.env.PUBLISHED = '';
    expect(() => repo.release('plan')).toThrow(/Set PUBLISHED/);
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
    ['cancelled', { submittedItemRevisionStatus: at('1.3.0', 'CANCELLED') }, false],
    ['waiting for a click', { submittedItemRevisionStatus: at('1.3.0', 'STAGED') }, false],
    ['under a warning', { warned: true }, false],
  ])('gets nothing when the version is %s', async (_, status, ok) => {
    const shop = store({ [`GET ${item}:fetchStatus`]: [status] });
    expect((await send(shop)).ok).toBe(ok);
    expect(shop.asked).toHaveLength(1);
  });

  it('publishes nothing when the upload failed', async () => {
    const shop = store({
      [`GET ${item}:fetchStatus`]: [{ publishedItemRevisionStatus: at('1.2.3') }, { lastAsyncUploadState: 'FAILED' }],
      [`POST /upload${item}:upload`]: [{ uploadState: 'IN_PROGRESS' }],
      [`POST ${item}:publish`]: [{}],
    });
    expect((await send(shop)).ok).toBe(false);
    expect(shop.keys()).not.toContain(`POST ${item}:publish`);
  });

  it.each(['REJECTED', 'CANCELLED'])('gets a version whose review was %s again when asked', async (state) => {
    const shop = store({
      [`GET ${item}:fetchStatus`]: [{ submittedItemRevisionStatus: at('1.3.0', state) }],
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

  it('signs a token with the secret, for under five minutes', async () => {
    const [header = '', payload = '', signature = ''] = firefoxToken('user:1', 's', 1_000_000).split('.');
    expect(JSON.parse(atob(header))).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(JSON.parse(atob(payload))).toMatchObject({ iss: 'user:1', iat: 1000, exp: 1120 });
    const verify = async (secret: string) => {
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
      return crypto.subtle.verify('HMAC', key, Buffer.from(signature, 'base64url'), new TextEncoder().encode(`${header}.${payload}`));
    };
    expect(await verify('s')).toBe(true);
    expect(await verify('other')).toBe(false);
  });

  it('is asked with that token', async () => {
    const shop = store({ [`GET ${versions}v1.3.0/`]: [{ file: { status: 'public' } }] });
    await send(shop);
    expect((shop.asked[0]!.init.headers as Record<string, string>).Authorization).toMatch(/^JWT [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('shows its visitors no notes that were written for GitHub', () => {
    expect(firefoxNotes('The zips below are for building from source.')).toBeNull();
  });
});

describe('a store', () => {
  it('without credentials is skipped, and says what is missing', async () => {
    const outcome = await attempt('Firefox Add-ons', { KEY: '', SECRET: undefined }, () => Promise.reject(new Error('called')));
    expect(outcome).toMatchObject({ ok: true, text: expect.stringContaining('KEY, SECRET') });
  });

  it('with only some of its credentials needs the owner', async () => {
    const outcome = await attempt('Firefox Add-ons', { KEY: 'k', SECRET: '' }, () => Promise.reject(new Error('called')));
    expect(outcome).toMatchObject({ ok: false, text: 'not sent: SECRET is missing in the "stores" environment.' });
  });

  it('that fails is reported instead of stopping the other', async () => {
    expect(await attempt('Chrome Web Store', { KEY: 'k' }, () => Promise.reject(new Error('503')))).toMatchObject({ ok: false, text: expect.stringContaining('503') });
  });
});

describe('stores.ts', () => {
  const { repo } = readConfig();
  const { name } = JSON.parse(readRoot('package.json'));
  const written = releaseBody('### Fixed\n\n- A stall.', { base: '1.2.3', version: '1.3.0', repo });
  let directory = '';
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    directory = mkdtempSync(join(tmpdir(), 'stores-'));
    for (const kind of ['chrome', 'firefox', 'sources']) writeFileSync(join(directory, `${name}-1.3.0-${kind}.zip`), kind);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(directory, { recursive: true });
  });

  const send = async (notes: string, answers: { unattested?: string; version?: string }) => {
    const asked: string[] = [];
    const http: Http = async (url) => {
      asked.push(url);
      return Response.json({ file: { status: 'public' } });
    };
    const verified: string[][] = [];
    const run: Run = (command, args) => {
      if (command === 'unzip') return JSON.stringify({ version: answers.version ?? '1.3.0' });
      verified.push([command, ...args]);
      if (answers.unattested && args.some((arg) => arg.endsWith(`-${answers.unattested}.zip`))) throw new Error('no attestation');
      return '';
    };
    const output = join(directory, 'output');
    const summary = join(directory, 'summary');
    await main(['v1.3.0', directory], { NOTES: notes, AMO_JWT_ISSUER: 'i', AMO_JWT_SECRET: 's', GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }, run, http);
    const problems = readFileSync(output, 'utf8').split('\n').slice(1, -2).join('\n');
    return { asked, verified, problems, summary: readFileSync(summary, 'utf8') };
  };

  it('sends packages that release.yml built on main', async () => {
    const { asked, verified, problems } = await send(written, {});
    expect(asked).toHaveLength(1);
    expect(problems).toBe('');
    expect(verified).toHaveLength(3);
    for (const [command, ...args] of verified) {
      expect([command, ...args.slice(0, 2)]).toEqual(['gh', 'attestation', 'verify']);
      const pinned = args.slice(3).join(' ');
      expect(pinned).toContain(`--repo ${repo}`);
      expect(pinned).toContain(`--cert-identity https://github.com/${repo}/.github/workflows/release.yml@refs/heads/main`);
      expect(pinned).toContain('--source-ref refs/heads/main');
    }
  });

  it.each(['chrome', 'firefox', 'sources'])('sends nothing when the %s package of its own release does not verify', async (unattested) => {
    const { asked, problems } = await send(written, { unattested });
    expect(asked).toEqual([]);
    expect(problems).toContain('did not verify');
  });

  it('keeps a release built any other way out of the stores, and says so without asking for help', async () => {
    const { asked, problems, summary } = await send('A release.', { unattested: 'chrome' });
    expect(asked).toEqual([]);
    expect(problems).toBe('');
    expect(summary).toContain('was not built by the release workflow');
  });

  it('sends nothing when the packages are of another version than the tag', async () => {
    const { asked, problems } = await send(written, { version: '1.2.3' });
    expect(asked).toEqual([]);
    expect(problems).toContain('holds version 1.2.3, not 1.3.0');
  });
});
