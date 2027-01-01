import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accessChanges, addToChangelog, compareVersions, hasNews, marksBreaking, nextVersion, notesFor, readConfig, releaseBody, withNewsVersion } from '../scripts/release/release';
import { attempt, firefoxNotes, firefoxToken, type Http, lacking, main, type Release, type Run, sendToChrome, sendToFirefox } from '../scripts/release/stores';
import { makeRepo, newsFile, readRoot } from './release-repo';

const commit = (subject: string, body = '') => ({ hash: '', subject, body });

describe('the next version', () => {
  it.each([
    ['a fix', [commit('fix(panel): stop a stall')], '3.1.2', 'patch'],
    ['a library update', [commit('chore(deps): bump wxt')], '3.1.2', 'patch'],
    ['a feature', [commit('fix: a'), commit('feat(popup): b')], '3.2.0', 'minor'],
    ['nothing that says', [commit('Tidy up')], '3.1.2', 'patch'],
    ['a feature in a squash', [commit('ci: tidy up (#4)', '* ci: tidy up\n\n* feat: a timer')], '3.2.0', 'minor'],
    ['a feature in a squash named for a fix', [commit('fix: a stall (#4)', '* fix: a stall\n\n* feat: a timer')], '3.2.0', 'minor'],
    ['a feature that the same squash took out', [commit('ci: tidy up (#4)', '* feat: a timer\n\n* Revert "feat: a timer"')], '3.1.2', 'patch'],
    ['a feature that came back', [commit('Reapply "feat: a timer" (#4)')], '3.2.0', 'minor'],
    ['a feature that came back by a second revert', [commit('Revert "Revert "feat: a timer" (#4)" (#5)')], '3.2.0', 'minor'],
    ['a feature that went', [commit('Revert "feat: a timer" (#4)')], '3.1.2', 'patch'],
  ])('after %s', (_, commits, version, bump) => {
    expect(nextVersion('3.1.1', commits, false)).toEqual({ version, bump });
  });

  it('after anything that breaks is a major one', () => {
    expect(nextVersion('3.1.1', [commit('feat: b')], true)).toEqual({ version: '4.0.0', bump: 'major' });
  });

  it.each(['feat!: a', 'fix(panel)!: a', 'feat: a\n\n* feat!: b', 'Revert "feat!: a"', 'fix: a\n\nBREAKING CHANGE: b', 'fix: a\n\n  - BREAKING-CHANGE: b', 'fix: a\n\nBreaking change: b', 'fix: a\n\n**Breaking:** b', 'feat: a\n\nbreaking changes in b'])(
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

  it('take what a squash holds when its subject says nothing to users', () => {
    const body = '* ci: tidy up\n\n* feat: a timer\n\n* fix: a stall\n\n* test: cover it';
    expect(notesFor([commit('ci: tidy up (#4)', body)], 'App')).toBe('### Added\n\n- A timer.\n\n### Fixed\n\n- A stall.');
    expect(notesFor([commit('feat: a clock (#4)', body)], 'App')).toBe('### Added\n\n- A clock.');
    expect(notesFor([commit('fix: a leak (#4)', body)], 'App')).toBe('### Added\n\n- A timer.\n\n### Fixed\n\n- A leak.');
    expect(notesFor([{ ...commit('ci: tidy up (#4)', body), outside: true }], 'App')).toContain('Internal changes only');
  });

  it.each(['ci', 'release', 'test-pages', 'ci,build', 'store-video'])('leave out a fix or a feature for the repo itself, scoped %s', (scope) => {
    for (const internal of [commit(`fix(${scope}): unzip for real (#4)`), commit('ci: tidy up (#4)', `* ci: tidy up\n\n* feat(${scope}): a fixed branch`)]) {
      expect(notesFor([internal], 'App')).toContain('Internal changes only');
      expect(hasNews([internal])).toBe(false);
      expect(nextVersion('3.1.1', [internal], false).bump).toBe('patch');
    }
  });

  it.each(['popup', 'stores', 'shorts-control', 'ci,popup'])('keep a fix scoped %s', (scope) => {
    expect(notesFor([commit(`fix(${scope}): a stall`)], 'App')).toBe('### Fixed\n\n- A stall.');
  });

  // The message that brought this workflow to main, which can't change any more.
  it('leave out the fix to the release workflow that its own commit lists', () => {
    const body = ['ci(release): let the robots ship the boring versions', 'ci(release): ask the owner first and trust no stray zip', 'fix(release): unzip for real and let deleted tags rest'];
    const commits = [commit('ci(release): let the robots ship the boring versions (#40)', body.map((line) => `* ${line}`).join('\n\n')), commit('fix(deps): patch ws')];
    expect(notesFor(commits, 'App')).toBe('### Changed\n\n- Updated the libraries App is built with.');
    expect(hasNews(commits)).toBe(false);
  });

  it('name from package.json and bun.lock only the libraries', () => {
    const outside = { ...commit('ci: tidy up (#4)', '* fix: quote a glob\n\n* fix(deps): patch ws'), outside: true };
    expect(notesFor([outside], 'App')).toBe('### Changed\n\n- Updated the libraries App is built with.');
    expect(hasNews([outside, { ...commit('fix: quote a glob'), outside: true }])).toBe(false);
  });

  it('name what came back and what went', () => {
    expect(notesFor([commit('Reapply "feat: a timer" (#9)')], 'App')).toBe('### Added\n\n- A timer.');
    expect(notesFor([commit('Revert "feat: a timer" (#9)')], 'App')).toBe('### Changed\n\n- Undone: a timer.');
  });

  it('mark what breaks, wherever the message says so', () => {
    expect(notesFor([commit('refactor!: drop old settings')], 'App')).toBe('### Changed\n\n- **Breaking:** Drop old settings.');
    expect(notesFor([commit('ci: tidy up', '* feat!: a timer')], 'App')).toBe('### Added\n\n- **Breaking:** A timer.');
    expect(notesFor([commit('fix(deps)!: bump wxt')], 'App')).toBe('### Changed\n\n- **Breaking:** Bump wxt.');
  });

  it('say so when there is nothing to notice', () => {
    expect(notesFor([commit('refactor: move a file')], 'App')).toContain('Internal changes only');
  });

  it('notify nobody a commit names', () => {
    expect(notesFor([commit('fix: thank @someone')], 'App')).toContain('- Thank `@someone`.');
  });

  it('go into a changelog above a version whose release is gone, compared with the last one that is not', () => {
    const changelog = '# Changelog\n\n## [1.0.1] - 2026-01-02\n\n## [1.0.0] - 2026-01-01\n\n[1.0.1]: a\n[1.0.0]: b\n';
    expect(addToChangelog(changelog, { version: '1.0.2', base: '1.0.0', latest: '1.0.1', date: '2026-02-03', notes: '- New.', repo: 'o/r' })).toBe(
      '# Changelog\n\n## [1.0.2] - 2026-02-03\n\n- New.\n\n## [1.0.1] - 2026-01-02\n\n## [1.0.0] - 2026-01-01\n\n' +
        '[1.0.2]: https://github.com/o/r/compare/v1.0.0...v1.0.2\n[1.0.1]: a\n[1.0.0]: b\n',
    );
  });

  it('go into a changelog above the last release, with a compare link', () => {
    const changelog = '# Changelog\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0\n';
    expect(addToChangelog(changelog, { version: '1.0.1', base: '1.0.0', latest: '1.0.0', date: '2026-02-03', notes: '### Fixed\n\n- $& stays.', repo: 'o/r' })).toBe(
      '# Changelog\n\n## [1.0.1] - 2026-02-03\n\n### Fixed\n\n- $& stays.\n\n## [1.0.0] - 2026-01-01\n\n- First.\n\n' +
        '[1.0.1]: https://github.com/o/r/compare/v1.0.0...v1.0.1\n[1.0.0]: https://github.com/o/r/releases/tag/v1.0.0\n',
    );
  });
});

describe('news for users', () => {
  it.each([
    ['a feature in a squash', commit('ci: tidy up', '* feat: a timer'), true],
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
    web_accessible_resources: [{ resources: ['a.html', 'b.html'], matches: ['https://a.example/*'] }],
    externally_connectable: { ids: ['a', 'b'] },
    minimum_chrome_version: '121',
    browser_specific_settings: { gecko: { strict_min_version: '142.0' } },
  };

  it('is the same in another order, version or file name', () => {
    const same = { ...manifest, version: '1.0.1', permissions: ['alarms', 'storage'], externally_connectable: { ids: ['b', 'a'] }, web_accessible_resources: [{ matches: ['https://a.example/*'], resources: ['b.html', 'a.html'] }], content_scripts: [{ js: ['content-2.js'], matches: ['https://b.example/*', 'https://a.example/*'] }] };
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
    ['data_collection_permissions', { browser_specific_settings: { gecko: { strict_min_version: '142.0', data_collection_permissions: { required: ['websiteActivity'] } } } }],
    ['externally_connectable', { externally_connectable: { ids: ['a', 'b'], matches: ['https://a.example/*'] } }],
    ['externally_connectable', { externally_connectable: undefined }],
    ['web_accessible_resources', { web_accessible_resources: [{ resources: ['a.html', 'b.html'], matches: ['<all_urls>'] }] }],
    ['web_accessible_resources', { web_accessible_resources: [{ resources: ['*'], matches: ['https://a.example/*'] }] }],
    ['minimum_chrome_version', { minimum_chrome_version: '130' }],
    ['firefox_versions', { browser_specific_settings: { gecko: { strict_min_version: '150.0' } } }],
    ['firefox_versions', { browser_specific_settings: { gecko: { strict_min_version: '142.0' }, gecko_android: {} } }],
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

  it("brings back a feature whose revert was reverted, with git's messages", () => {
    repo.change('src/a.ts', '2', 'feat: a gap');
    repo.git('revert', '--no-edit', 'HEAD');
    repo.git('revert', '--no-edit', 'HEAD');
    expect(repo.release('plan')).toContain('version=1.3.0');
    repo.release('prepare', '1.3.0', 'notes.md');
    expect(repo.read('notes.md')).toMatch(/^### Added\n\n- A gap\.\n\n<!--/);
    repo.git('checkout', '.');
    repo.git('revert', '--no-edit', 'HEAD');
    expect(repo.release('plan')).toContain('version=1.2.4');
  });

  it("brings back a feature whose revert was reverted, with GitHub's messages", () => {
    repo.change('src/a.ts', '2', 'feat: a gap (#7)');
    repo.change('src/a.ts', '3', 'Revert "feat: a gap" (#8)\n\nReverts o/r#7');
    repo.change('src/a.ts', '2', 'Revert "Revert "feat: a gap"" (#9)\n\nReverts o/r#8');
    expect(repo.release('plan')).toContain('version=1.3.0');
  });

  it('counts what a squash lists only when it changes the extension', () => {
    const body = '\n\n* ci: tidy up\n\n* feat: a timer';
    repo.change('bun.lock', '2', `ci: tidy up (#4)${body}`);
    expect(repo.release('plan')).toContain('version=1.2.4');
    repo.change('src/a.ts', '2', `ci: tidy up (#5)${body}`);
    expect(repo.release('plan')).toContain('version=1.3.0');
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

  it('finishes a release whose run stopped before publishing, before anything newer', () => {
    repo.change('src/a.ts', '2', 'feat: a timer');
    repo.tag('1.3.0');
    repo.taggedBy({ conclusion: 'failure' });
    repo.change('src/a.ts', '3', 'fix: a stall');
    expect(repo.release('plan')).toBe('base=1.2.3\nversion=1.3.0\nbump=minor\nfinish=true\n');
    repo.release('notes', '1.3.0', 'notes.md');
    expect(repo.read('notes.md')).toContain('- A timer.');
    expect(repo.read('notes.md')).not.toContain('stall');
    repo.github({ releases: [{ tagName: 'v1.3.0', isDraft: true }, { tagName: 'v1.2.3', isDraft: false }] });
    expect(repo.release('plan')).toContain('finish=true\n');
    repo.github({ releases: [{ tagName: 'v1.3.0', isDraft: false }, { tagName: 'v1.2.3', isDraft: false }] });
    expect(repo.release('plan')).toBe('base=1.3.0\nversion=1.3.1\nbump=patch\nfinish=false\n');
  });

  it('finishes a release under the version it was tagged with', () => {
    repo.change('src/a.ts', '2', 'fix: a stall');
    repo.tag('1.3.0');
    repo.taggedBy({ conclusion: 'cancelled' });
    expect(repo.release('plan')).toContain('version=1.3.0\n');
  });

  describe('with a tag whose release is gone', () => {
    /** What the owner has to approve, when nothing but the tags and commits says so. */
    const reasons = (version: string) => {
      const packages = join(repo.dir, 'packages');
      for (const browser of ['chrome', 'firefox']) repo.write(`packages/${browser}/manifest.json`, '{}');
      const output = repo.release('approval', version, packages, packages);
      rmSync(packages, { recursive: true });
      return output;
    };
    beforeEach(() => {
      repo.change('src/a.ts', '2', 'feat: a timer');
      repo.tag('1.3.0');
    });

    it.each(['failure', 'cancelled', 'timed_out'])('asks nothing when its run ended in %s before publishing', (conclusion) => {
      repo.taggedBy({ conclusion });
      expect(reasons('1.3.0')).toBe('');
    });

    it.each<[string, () => void]>([
      ['its run published it', () => repo.taggedBy({ conclusion: 'failure' }, 'Published')],
      ['its run succeeded', () => repo.taggedBy({ conclusion: 'success' })],
      ['its run is not over', () => repo.taggedBy({ conclusion: null })],
      ['another workflow stopped', () => repo.taggedBy({ conclusion: 'failure', path: '.github/workflows/ci.yml' })],
      ['a run on another branch stopped', () => repo.taggedBy({ conclusion: 'failure', head_branch: 'side' })],
      ['a run of another commit stopped', () => repo.taggedBy({ conclusion: 'failure', head_sha: 'abc' })],
      ['no run tagged it', () => {}],
    ])('asks before it publishes it when %s', (_, answer) => {
      answer();
      expect(repo.release('plan')).toBe('base=1.2.3\nversion=1.3.0\nbump=minor\nfinish=true\n');
      expect(reasons('1.3.0')).toContain('v1.3.0 is tagged but has no GitHub Release');
    });

    it('asks to release a newer version instead, once something has changed', () => {
      repo.change('src/a.ts', '3', 'fix: the timer');
      expect(repo.release('plan')).toBe('base=1.2.3\nversion=1.3.1\nbump=minor\nfinish=false\n');
      expect(reasons('1.3.1')).toContain('1.3.1 has all of its changes');
      repo.release('prepare', '1.3.1', 'notes.md');
      expect(JSON.parse(repo.read('package.json')).version).toBe('1.3.1');
      expect(repo.read('notes.md')).toContain('- A timer.');
      expect(repo.read('notes.md')).toContain('- The timer.');
      expect(repo.read('notes.md')).toContain('compare/v1.2.3...v1.3.1');
    });
  });

  it('counts only versions that are part of main', () => {
    repo.change('src/a.ts', '2', 'fix: a stall');
    repo.git('checkout', '-q', '-b', 'side');
    repo.change('src/b.ts', '1', 'feat: a timer');
    repo.tag('9.0.0');
    repo.github({ releases: [{ tagName: 'v9.0.0', isDraft: false }, { tagName: 'v1.2.3', isDraft: false }] });
    repo.git('checkout', '-q', 'main');
    expect(repo.release('plan')).toContain('base=1.2.3\nversion=1.2.4\n');
    expect(repo.release('base', '9.1.0')).toBe('1.2.3\n');
  });

  it('counts a draft as no release', () => {
    repo.change('src/a.ts', '2', 'fix: a stall');
    repo.tag('1.2.4');
    repo.github({ releases: [{ tagName: 'v1.2.4', isDraft: true }, { tagName: 'v1.2.3', isDraft: false }] });
    expect(repo.release('base', '1.3.0')).toBe('1.2.3\n');
  });

  it('refuses to guess what was released', () => {
    repo.github({ releases: [] });
    expect(() => repo.release('plan')).toThrow(/No GitHub Release is part of this branch/);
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
    // STAGED_PUBLISH would leave it waiting for a click.
    expect(JSON.parse(shop.asked.at(-1)!.init.body as string)).toEqual({ publishType: 'DEFAULT_PUBLISH' });
  });

  it.each([
    ['live', { publishedItemRevisionStatus: at('1.3.0') }, true, 'is live'],
    ['in review', { submittedItemRevisionStatus: at('1.3.0', 'PENDING_REVIEW') }, true, 'is in review'],
    ['rejected', { submittedItemRevisionStatus: at('1.3.0', 'REJECTED') }, false, 'rejected 1.3.0'],
    ['cancelled', { submittedItemRevisionStatus: at('1.3.0', 'CANCELLED') }, false, 'no longer reviews 1.3.0'],
    ['waiting for a click', { submittedItemRevisionStatus: at('1.3.0', 'STAGED') }, false, 'waits for a click on Publish'],
    ['under a warning', { warned: true }, false, 'policy warning'],
    ['taken down', { takenDown: true, publishedItemRevisionStatus: at('1.3.0') }, false, 'policy takedown'],
  ])('gets nothing when the version is %s', async (_, status, ok, text) => {
    const shop = store({ [`GET ${item}:fetchStatus`]: [status] });
    expect(await send(shop)).toMatchObject({ ok, text: expect.stringContaining(text) });
    expect(shop.asked).toHaveLength(1);
  });

  it('leaves an approved version that waits for a click alone when asked to send it again', async () => {
    const shop = store({ [`GET ${item}:fetchStatus`]: [{ submittedItemRevisionStatus: at('1.3.0', 'STAGED') }] });
    expect((await send(shop, { resend: true })).ok).toBe(false);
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
    const uploaded = shop.asked.find(({ key }) => key === `POST ${api}/upload/`)!.init.body as FormData;
    expect(uploaded.get('channel')).toBe('listed');
    expect(await (uploaded.get('upload') as File).text()).toBe('firefox');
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
    const shop = store({ [`GET ${versions}v1.3.0/`]: [{ id: 9, file: { status }, release_notes: { 'en-US': 'Added: a timer.' } }] });
    expect((await send(shop)).ok).toBe(ok);
    expect(shop.asked).toHaveLength(1);
  });

  it.each([
    ['public', null],
    ['unreviewed', null],
    ['unreviewed', {}],
    ['unreviewed', { 'en-US': '' }],
  ])('gets the notes that an earlier run could not send, for a version that is %s with the notes %j', async (status, release_notes) => {
    const replies = { [`GET ${versions}v1.3.0/`]: [{ id: 9, file: { status }, release_notes }] };
    const shop = store({ ...replies, [`PATCH ${versions}9/`]: [{}] });
    expect((await send(shop)).ok).toBe(true);
    expect(JSON.parse(shop.asked.at(-1)!.init.body as string)).toEqual({ release_notes: { 'en-US': 'Added:\n\n- A timer.' } });
    // As long as they don't arrive, this is not done.
    const down = store({ ...replies, [`PATCH ${versions}9/`]: [new Response('down', { status: 503 })] });
    await expect(send(down)).rejects.toThrow('answered 503');
  });

  it.each([401, 500, 503])('submits nothing when asking for the version answers %s', async (status) => {
    const shop = store({ [`GET ${versions}v1.3.0/`]: [new Response('down', { status })] });
    await expect(send(shop)).rejects.toThrow(`answered ${status}`);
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
    const shop = store({ [`GET ${versions}v1.3.0/`]: [{ file: { status: 'public' }, release_notes: { 'en-US': 'Added: a timer.' } }] });
    await send(shop);
    expect((shop.asked[0]!.init.headers as Record<string, string>).Authorization).toMatch(/^JWT [\w-]+\.[\w-]+\.[\w-]+$/);
  });

  it('shows its visitors no notes that were written for GitHub', () => {
    expect(firefoxNotes('The zips below are for building from source.')).toBeNull();
  });
});

describe('a store', () => {
  it('without credentials says what is missing', () => {
    expect(lacking('Firefox Add-ons', { KEY: '', SECRET: undefined })).toMatchObject({ ok: true, unset: true, text: expect.stringContaining('KEY, SECRET') });
  });

  it('with only some of its credentials needs the owner', () => {
    const outcome = lacking('Firefox Add-ons', { KEY: 'k', SECRET: '' });
    expect(outcome).toMatchObject({ ok: false, text: 'not sent: SECRET is missing in the "stores" environment.' });
    expect(outcome).not.toHaveProperty('unset');
  });

  it('with all of its credentials lacks nothing', () => {
    expect(lacking('Firefox Add-ons', { KEY: 'k' })).toBeNull();
  });

  it('that fails is reported instead of stopping the other', async () => {
    expect(await attempt('Chrome Web Store', () => Promise.reject(new Error('503')))).toMatchObject({ ok: false, text: expect.stringContaining('503') });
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

  const send = async (notes: string, answers: { unattested?: string; version?: string }, keys: object = { AMO_JWT_ISSUER: 'i', AMO_JWT_SECRET: 's' }) => {
    const asked: string[] = [];
    const http: Http = async (url) => {
      asked.push(url);
      return Response.json({ file: { status: 'public' }, release_notes: { 'en-US': 'Fixed: a stall.' } });
    };
    const verified: string[][] = [];
    const run: Run = (command, args) => {
      if (command === 'unzip') return JSON.stringify({ version: answers.version ?? '1.3.0' });
      verified.push([command, ...args]);
      if (answers.unattested && args.some((arg) => arg.endsWith(`-${answers.unattested}.zip`))) throw new Error('no attestation');
      return '';
    };
    const output = join(directory, 'output');
    rmSync(output, { force: true });
    const summary = join(directory, 'summary');
    await main(['v1.3.0', directory], { NOTES: notes, ...keys, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary }, run, http);
    const written = readFileSync(output, 'utf8');
    const read = (key: string) => new RegExp(`^${key}<<(.+)\\n([\\s\\S]*?)\\n\\1$`, 'm').exec(written)?.[2];
    return { asked, verified, problems: read('problems'), unset: read('unset'), summary: readFileSync(summary, 'utf8') };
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

  it.each([
    ['a release it may send', {}],
    ['a release it may not send', { unattested: 'chrome' }],
  ])('names each store without credentials on %s, and no longer once they are set', async (_, answers) => {
    const neither = await send(written, answers, {});
    expect(neither.asked).toEqual([]);
    expect(neither.unset).toMatch(/Chrome Web Store: .*CWS_PUBLISHER_ID.*\n.*Firefox Add-ons: .*AMO_JWT_ISSUER, AMO_JWT_SECRET/);
    expect((await send(written, answers)).unset).not.toContain('Firefox');
    const keys = { AMO_JWT_ISSUER: 'i', AMO_JWT_SECRET: 's', CWS_PUBLISHER_ID: 'p', GCP_WORKLOAD_IDENTITY_PROVIDER: 'w', GCP_SERVICE_ACCOUNT: 'a' };
    expect((await send(written, answers, keys)).unset).toBe('');
  });

  it('sends nothing when the packages are of another version than the tag', async () => {
    const { asked, problems } = await send(written, { version: '1.2.3' });
    expect(asked).toEqual([]);
    expect(problems).toContain('holds version 1.2.3, not 1.3.0');
  });
});
