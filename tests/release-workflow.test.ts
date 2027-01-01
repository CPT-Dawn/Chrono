import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readConfig } from '../scripts/release/release';
import { makeRepo, NODE, readRoot } from './release-repo';

// release.yml's own shell runs here, with gh and bun replaced by stand-ins.
const workflow = readRoot('.github/workflows/release.yml');
/** Each job's text, by its id. */
const jobs: Record<string, string> = Object.fromEntries(
  [...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|(?![\s\S]))/gm)].map(([, id, text]) => [id, text!]),
);
const jobsWith = (part: string) => Object.entries(jobs).filter(([, text]) => text.includes(part)).map(([id]) => id);

/** The shell of one step. */
function script(job: string, step: string): string {
  const text = jobs[job]!.split(`- name: ${step}\n`)[1]?.split(/^      - /m)[0];
  const run = /^ {8}run: \|\n((?: {10}.*\n|\n)+)/m.exec(text ?? '')?.[1];
  if (!run) throw new Error(`${job} has no step "${step}" with a script`);
  return run.replace(/^ {10}/gm, '');
}

describe('the release setup', () => {
  const config = readConfig();

  it('names the add-on the manifest declares, and a reviewer note AMO accepts', () => {
    expect(readRoot('wxt.config.ts')).toContain(`id: '${config.firefoxId}'`);
    expect(readRoot('README.md')).toContain(config.chromeId);
    expect(config.reviewerNotes.length).toBeLessThanOrEqual(3000);
    expect(config.reviewerNotes).toContain(JSON.parse(readRoot('package.json')).packageManager.replace('bun@', 'Bun '));
    if (config.newsFile) expect(readRoot(config.newsFile)).toMatch(/^export const NEWS_VERSION = '\d+\.\d+\.\d+';$/m);
  });

  it('pins every action to a commit, with its version alongside', () => {
    const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)].map((match) => match[1]!).filter((action) => !action.startsWith('./'));
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
  });

  it('builds and runs dependencies only where nothing can be written and no secret is', () => {
    expect(jobsWith('bun install')).toEqual(['plan', 'build']);
    for (const id of jobsWith('bun install')) {
      expect(jobs[id], id).toContain('permissions:\n      contents: read\n');
      expect(jobs[id], id).not.toMatch(/: write|secrets\.|environment:/);
    }
  });

  it('gives the store keys to the last job alone, in the environment limited to main', () => {
    expect(jobsWith('secrets.')).toEqual(['stores']);
    expect(jobs.stores).toContain('environment: stores\n');
    expect(jobs.approve).toContain('environment: major-release\n');
  });

  it('checks and builds the release commit, not main', () => {
    const ci = readRoot('.github/workflows/ci.yml');
    const count = (text: string, part: string) => text.split(part).length - 1;
    expect(jobs.checks).toContain('sha: ${{ needs.prepare.outputs.sha }}');
    for (const [text, sha] of [[ci, 'inputs.sha'], [jobs.build!, 'needs.prepare.outputs.sha']] as const) {
      const checkouts = count(text, 'uses: actions/checkout@');
      expect(checkouts).toBeGreaterThan(0);
      expect(count(text, `ref: \${{ ${sha} && 'release-next' || '' }}`)).toBe(checkouts);
      expect(count(text, 'run: test "$(git rev-parse HEAD)" = "$SHA"')).toBe(checkouts);
    }
  });

  it('checks the approval, attests the packages, tags, and publishes, in that order', () => {
    const order = ['release.ts approval', 'uses: actions/attest@', 'git push --atomic', 'gh release create'].map((step) => jobs.publish!.indexOf(step));
    expect(order[0]).toBeGreaterThan(0);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('builds with the Node.js version CI tests', () => {
    const nodes = (text: string) => new Set([...text.matchAll(/node-version: (\S+)/g)].map((match) => match[1]));
    expect(nodes(workflow)).toEqual(nodes(readRoot('.github/workflows/ci.yml')));
  });
});

describe('which jobs run', () => {
  type Needs = Record<string, { result: string; outputs: Record<string, string> }>;
  const done = (outputs: Record<string, string> = {}) => ({ result: 'success', outputs });
  const planned = (outputs: Record<string, string> = {}) => done({ release: 'true', approval: 'false', finish: 'false', version: '1.3.0', ...outputs });
  const weekly = { event_name: 'schedule', ref: 'refs/heads/main', event: { schedule: '23 4 * * 3' } };
  const daily = { ...weekly, event: { schedule: '41 7 * * *' } };
  const byHand = { ...weekly, event_name: 'workflow_dispatch', event: {} };
  const pull = { ...byHand, event_name: 'pull_request', ref: 'refs/pull/1/merge' };

  /** Whether a job's condition holds. GitHub's expressions read as JavaScript, as far as these use them. */
  function runs(job: string, needs: Needs, github: object = weekly, inputs: object = {}): boolean {
    const [, folded, line] = /^    if: (?:>-\n((?: {6}.*\n)+)|(.*)\n)/m.exec(jobs[job]!) ?? [];
    const condition = (folded ?? line!).replace(/^\$\{\{|\}\}$/g, '');
    const all = new Proxy(needs, { get: (target, id: string) => target[id] ?? { result: 'skipped', outputs: {} } });
    const needed = /^    needs: \[?([^\]\n]+)/m.exec(jobs[job]!)?.[1]?.split(', ') ?? [];
    // Without one of these, GitHub adds "and everything before it succeeded".
    if (!/cancelled\(\)|always\(\)/.test(condition) && needed.some((id) => all[id]!.result !== 'success')) return false;
    return Boolean(new Function('github', 'inputs', 'needs', 'cancelled', 'always', `return (${condition.trim()})`)(github, inputs, all, () => false, () => true));
  }

  it('asks the owner when the plan says so, and only then', () => {
    expect(runs('approve', { plan: planned({ approval: 'true' }) })).toBe(true);
    expect(runs('approve', { plan: planned({ approval: '' }) })).toBe(true);
    expect(runs('approve', { plan: planned() })).toBe(false);
  });

  it.each([
    ['failure', false],
    ['cancelled', false],
    ['skipped', false],
    ['success', true],
  ])('prepares what needs approval when the approval is %s: %s', (result, expected) => {
    expect(runs('prepare', { plan: planned({ approval: 'true' }), approve: { result, outputs: {} } })).toBe(expected);
  });

  it('prepares a release only when there is one, on main, for real', () => {
    expect(runs('prepare', { plan: planned() })).toBe(true);
    expect(runs('prepare', { plan: planned({ approval: '' }) })).toBe(false);
    expect(runs('prepare', { plan: planned({ release: 'false' }) })).toBe(false);
    expect(runs('prepare', { plan: planned() }, pull)).toBe(false);
    expect(runs('prepare', { plan: planned() }, byHand, { dry_run: true })).toBe(false);
  });

  it('goes no further when the release was not prepared', () => {
    for (const job of ['checks', 'build']) {
      expect(runs(job, { plan: planned(), prepare: done({ sha: 'a' }) }), job).toBe(true);
      expect(runs(job, { plan: planned(), prepare: done({ sha: '' }) }), job).toBe(false);
    }
  });

  it.each(['checks', 'build'])('publishes nothing unless %s succeeded', (job) => {
    const needs = { plan: planned(), prepare: done({ sha: 'a' }), checks: done(), build: done() };
    expect(runs('publish', needs)).toBe(true);
    for (const result of ['failure', 'cancelled', 'skipped']) {
      expect(runs('publish', { ...needs, [job]: { result, outputs: {} } }), result).toBe(false);
    }
  });

  it('visits the stores after a release, every day, and for a tag', () => {
    expect(runs('stores', { publish: done({ tag: 'v1.3.0' }) })).toBe(true);
    expect(runs('stores', {}, daily)).toBe(true);
    expect(runs('stores', {}, byHand, { tag: 'v1.3.0' })).toBe(true);
    expect(runs('stores', { publish: done({ tag: '' }) })).toBe(false);
    expect(runs('stores', {}, { ...byHand, ref: 'refs/heads/side' }, { tag: 'v1.3.0' })).toBe(false);
    expect(runs('stores', { publish: done({ tag: 'v1.3.0' }) }, byHand, { dry_run: true })).toBe(false);
  });
});

describe('the steps', () => {
  let repo: ReturnType<typeof makeRepo>;
  let temp = '';
  const at = (...path: string[]) => join(temp, ...path);
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : []);
  /** Every call of gh, as one line each. */
  const calls = () => lines(at('gh.log'));
  const output = () => lines(at('output'));
  const remote = (ref: string) => repo.git('ls-remote', 'origin', ref).split('\t')[0];
  const head = () => repo.git('rev-parse', 'HEAD').trim();

  const command = (name: string, text: string) => {
    mkdirSync(at('bin'), { recursive: true });
    writeFileSync(at('bin', name), `#!/usr/bin/env bash\n${text}\n`);
    chmodSync(at('bin', name), 0o755);
  };
  /** gh logs its arguments and answers with this shell, where $* is what was asked. */
  const gh = (answer = '') => command('gh', `echo "$*" >> "${at('gh.log')}"\n${answer}`);

  /** Runs a step the way GitHub does. */
  function run(job: string, step: string, env: Record<string, string> = {}) {
    const { status, stdout, stderr } = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script(job, step)], {
      cwd: repo.dir,
      encoding: 'utf8',
      env: {
        ...repo.env,
        PATH: `${at('bin')}:${process.env.PATH}`,
        RUNNER_TEMP: temp,
        GITHUB_OUTPUT: at('output'),
        GITHUB_STEP_SUMMARY: at('summary'),
        GITHUB_REPOSITORY: 'o/r',
        GITHUB_RUN_ID: '7',
        ...env,
      },
    });
    return { ok: status === 0, log: stdout + stderr };
  }

  const manifest = (extra: object = {}) => JSON.stringify({ permissions: ['storage'], ...extra });
  /** A package, which here is only its manifest's text. The unzip below knows. */
  const zip = (path: string, text: string) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  /** gh release download gives the last release's packages. */
  const DOWNLOAD = `if [[ "$*" == "release download"* ]]; then dir="\${!#}"; mkdir -p "$dir"; cp "$(dirname "$0")"/../last/*.zip "$dir"; fi`;

  beforeEach(() => {
    repo = makeRepo();
    temp = mkdtempSync(join(tmpdir(), 'steps-'));
    repo.git('init', '-q', '--bare', at('origin.git'));
    repo.git('remote', 'add', 'origin', at('origin.git'));
    repo.git('push', '-q', 'origin', 'main', 'v1.2.3');
    // "bun run wxt build -b BROWSER" builds what the test put in new/. The scripts run in Node.
    command(
      'bun',
      `if [ "$1" = run ]; then mkdir -p ".output/$5-mv3"; cp "${temp}/new/$5.json" ".output/$5-mv3/manifest.json"; exit; fi
script=$1; shift
exec node ${NODE.join(' ')} "${repo.scripts}/\${script#scripts/release/}" "$@"`,
    );
    command('unzip', 'mkdir -p "$4"; cp "$2" "$4/manifest.json"'); // unzip -q FILE -d DIRECTORY
    for (const browser of ['chrome', 'firefox']) zip(at('last', `app-1.2.3-${browser}.zip`), manifest());
    gh(DOWNLOAD);
  });
  afterEach(() => {
    repo.remove();
    rmSync(temp, { recursive: true, force: true });
  });

  describe('compare', () => {
    const compare = (chrome: string, firefox = manifest(), env: Record<string, string> = {}) => {
      mkdirSync(at('new'));
      writeFileSync(at('new', 'chrome.json'), chrome);
      writeFileSync(at('new', 'firefox.json'), firefox);
      const result = run('plan', "Compare the packages with the last release's", { BASE: '1.2.3', VERSION: '1.2.4', BUMP: 'patch', FINISH: 'false', ...env });
      expect(result.ok, result.log).toBe(true);
      return output();
    };

    it('finds nothing to release in the same packages', () => {
      expect(compare(manifest())).toEqual(['release=false', 'approval=false']);
      expect(lines(at('summary'))[0]).toContain('Nothing to release');
    });

    it('releases a changed package without asking', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(compare(manifest({ name: 'b' }))).toEqual(['release=true', 'approval=false']);
      expect(readFileSync(at('summary'), 'utf8')).toContain('- A stall.');
    });

    it('asks first when either package can reach more', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(compare(manifest(), manifest({ host_permissions: ['<all_urls>'] }))).toEqual(['release=true', 'approval=true']);
      expect(readFileSync(at('summary'), 'utf8')).toContain('In the firefox package, host_permissions was []');
    });

    it('finishes a tagged release whatever its packages are like', () => {
      repo.change('package.json', '{\n  "name": "app",\n  "version": "1.2.4"\n}\n', 'chore(release): 1.2.4');
      repo.git('tag', 'v1.2.4');
      expect(compare(manifest(), manifest(), { FINISH: 'true' })).toEqual(['release=true', 'approval=false']);
      expect(readFileSync(at('summary'), 'utf8')).toContain('tagged but never published');
    });

    it('asks first for a major version', () => {
      repo.change('src/a.ts', '2', 'feat!: start over');
      expect(compare(manifest({ name: 'b' }), manifest(), { VERSION: '2.0.0', BUMP: 'major' })).toEqual(['release=true', 'approval=true']);
    });
  });

  describe('commit', () => {
    const commit = (env: Record<string, string>) => run('prepare', 'Commit the version and its notes', { VERSION: '1.2.4', FINISH: 'false', GITHUB_SHA: head(), ...env });

    it('puts the release on release-next', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      const result = commit({});
      expect(result.ok, result.log).toBe(true);
      expect(repo.git('log', '-1', '--format=%s').trim()).toBe('chore(release): 1.2.4');
      expect(remote('release-next')).toBe(head());
      expect(output()).toEqual([`sha=${head()}`]);
    });

    it('starts over when main is not the commit that was planned and approved', () => {
      const approved = head();
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(commit({ GITHUB_SHA: approved }).ok).toBe(true);
      expect(calls()).toEqual(['workflow run release.yml --ref main']);
      expect(output()).toEqual([]);
      expect(remote('release-next')).toBe('');
    });

    it('takes the tagged commit to finish its release', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      repo.change('package.json', '{\n  "name": "app",\n  "version": "1.2.4"\n}\n', 'chore(release): 1.2.4');
      repo.git('tag', 'v1.2.4');
      const tagged = head();
      repo.change('src/a.ts', '3', 'feat: a timer');
      const result = commit({ FINISH: 'true' });
      expect(result.ok, result.log).toBe(true);
      expect(remote('release-next')).toBe(tagged);
      expect(readFileSync(at('notes.md'), 'utf8')).toContain('- A stall.');
    });
  });

  describe('the approval check before publishing', () => {
    const check = (built: string, env: Record<string, string>) => {
      for (const browser of ['chrome', 'firefox']) zip(at('release', 'packages', `app-${env.VERSION}-${browser}.zip`), browser === 'chrome' ? built : manifest());
      const result = run('publish', 'Check that the owner approved what needs it', env);
      // Stopped, but for this reason and no other.
      if (!result.ok) expect(result.log).toContain("needs the owner's approval");
      return result.ok;
    };

    it('lets an ordinary release through', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(check(manifest({ name: 'b' }), { VERSION: '1.2.4', APPROVED: 'skipped' })).toBe(true);
    });

    it.each([
      ['skipped', false],
      ['failure', false],
      ['success', true],
    ])('with an approval that is %s, lets new access through: %s', (APPROVED, expected) => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(check(manifest({ permissions: ['storage', 'tabs'] }), { VERSION: '1.2.4', APPROVED })).toBe(expected);
    });

    it.each([
      ['skipped', false],
      ['success', true],
    ])('with an approval that is %s, lets a breaking change through: %s', (APPROVED, expected) => {
      repo.change('src/a.ts', '2', 'feat!: start over');
      expect(check(manifest(), { VERSION: '2.0.0', APPROVED })).toBe(expected);
    });

    it('stops a breaking change under a version that is not major', () => {
      repo.change('src/a.ts', '2', 'feat!: start over');
      expect(check(manifest(), { VERSION: '1.2.4', APPROVED: 'skipped' })).toBe(false);
    });

    it('stops a major version whose commits say nothing', () => {
      repo.change('src/a.ts', '2', 'fix: a stall');
      expect(check(manifest(), { VERSION: '2.0.0', APPROVED: 'skipped' })).toBe(false);
    });
  });

  describe('moving main and the tag', () => {
    const jobsAnswer = (...results: [name: string, conclusion: string | null][]) => {
      writeFileSync(at('jobs.json'), JSON.stringify({ jobs: results.map(([name, conclusion]) => ({ name, conclusion, html_url: 'https://example.com' })) }));
      gh(`if [[ "$*" == *"/jobs?"* ]]; then cat "${at('jobs.json')}"; fi`);
    };
    let sha = '';
    let before = '';
    const move = () => run('publish', 'Move main and the tag to the release', { SHA: sha, TAG: 'v1.2.4' });
    beforeEach(() => {
      before = head();
      repo.git('checkout', '-q', '-b', 'release-next');
      repo.change('src/a.ts', '2', 'chore(release): 1.2.4');
      repo.git('push', '-q', 'origin', 'release-next');
      sha = head();
    });

    it('reports the checks on the release, then moves both at once', () => {
      jobsAnswer(['Plan', 'success'], ['Checks / one', 'success'], ['Checks / two (1/2)', 'success'], ['Tag and publish', null]);
      const result = move();
      expect(result.ok, result.log).toBe(true);
      const statuses = calls().filter((call) => call.includes('/statuses/'));
      expect(statuses.map((call) => /context=(.*) -f/.exec(call)?.[1])).toEqual(['one', 'two (1/2)']);
      expect(statuses[0]).toContain(`repos/o/r/statuses/${sha} --silent -f state=success`);
      expect([remote('refs/heads/main'), remote('refs/tags/v1.2.4'), remote('release-next')]).toEqual([sha, sha, '']);
      expect(output()).toEqual(['tag=v1.2.4']);
    });

    it.each<[string, [string, string | null][]]>([
      ['one failed', [['Checks / one', 'success'], ['Checks / two', 'failure']]],
      ['one was skipped', [['Checks / one', 'skipped'], ['Checks / two', 'success']]],
      ['one is unfinished', [['Checks / one', null], ['Checks / two', 'success']]],
      ['none ran', [['Plan', 'success']]],
    ])('reports nothing and moves nothing when %s', (_, results) => {
      jobsAnswer(...results);
      const result = move();
      expect(result.ok).toBe(false);
      expect(result.log).toContain('not every check passed');
      expect(calls().filter((call) => call.includes('/statuses/'))).toEqual([]);
      expect([remote('refs/heads/main'), remote('refs/tags/v1.2.4')]).toEqual([before, '']);
    });

    it('starts over when main has moved', () => {
      jobsAnswer(['Checks / one', 'success']);
      repo.git('checkout', '-q', 'main');
      repo.change('src/b.ts', '1', 'fix: another');
      repo.git('push', '-q', 'origin', 'main');
      expect(move().ok).toBe(true);
      expect(calls()).toContain('workflow run release.yml --ref main');
      expect(output()).toEqual([]);
      expect(remote('refs/tags/v1.2.4')).toBe('');
    });

    it('goes on with a tag that is there from an earlier attempt', () => {
      repo.git('push', '-q', 'origin', `${sha}:refs/tags/v1.2.4`);
      expect(move().ok).toBe(true);
      expect(output()).toEqual(['tag=v1.2.4']);
      expect(remote('refs/heads/main')).toBe(before);
    });
  });

  describe('publishing the GitHub Release', () => {
    beforeEach(() => {
      repo.write('scripts/release/config.json', '{"name":"App"}');
      zip(at('release', 'packages', 'app-1.2.4-chrome.zip'), manifest());
    });
    const publish = () => run('publish', 'Publish the GitHub Release', { TAG: 'v1.2.4' });

    it('creates it', () => {
      gh('if [[ "$*" == "release view"* ]]; then exit 1; fi');
      expect(publish().ok).toBe(true);
      expect(calls().at(-1)).toMatch(/^release create v1\.2\.4 .*app-1\.2\.4-chrome\.zip --verify-tag --title App 1\.2\.4 --notes-file /);
    });

    it('publishes the draft an earlier attempt left', () => {
      gh();
      expect(publish().ok).toBe(true);
      expect(calls().slice(1).map((call) => call.split(' ').slice(0, 3).join(' '))).toEqual(['release upload v1.2.4', 'release edit v1.2.4']);
      expect(calls().at(-1)).toContain('--draft=false');
    });
  });

  describe('telling the owner', () => {
    const ORDER = ['plan', 'approve', 'prepare', 'checks', 'build', 'publish', 'stores'];
    /** The issue calls of a run with these results, when OPEN is the open issue's number. */
    const tell = (results: Record<string, string>, { problems = '', open = '' } = {}) => {
      gh(`if [[ "$*" == "issue list"* ]]; then echo "${open}"; fi`);
      const needs = Object.fromEntries(ORDER.map((id) => [id, { result: results[id] ?? 'success', outputs: id === 'stores' ? { problems } : {} }]));
      const result = run('report', 'Open, update or close the issues', { NEEDS: JSON.stringify(needs), RUN_URL: 'https://run', OWNER: 'owner' });
      expect(result.ok, result.log).toBe(true);
      return calls().filter((call) => !call.startsWith('issue list'));
    };

    it('waits for every job it reports on', () => {
      expect(jobs.report).toContain(`needs: [${ORDER.join(', ')}]\n`);
      expect(jobs.report).toContain('always()');
    });

    it('says nothing when all went well, and closes what was open', () => {
      expect(tell({ approve: 'skipped' })).toEqual([]);
      expect(tell({ approve: 'skipped' }, { open: '3' }).map((call) => call.slice(0, 13))).toEqual(['issue close 3', 'issue close 3']);
    });

    it.each(['plan', 'prepare', 'checks', 'build', 'publish'].flatMap((job) => ['failure', 'cancelled'].map((result) => [job, result] as const)))(
      'opens an issue when %s ends in %s',
      (job, result) => {
        const [issue, ...rest] = tell({ [job]: result, stores: 'skipped' });
        expect(issue).toMatch(/^issue create --title A release failed .*--assignee owner$/);
        expect(issue).toContain(`at: ${job}.`);
        expect(rest).toEqual([]);
      },
    );

    it('says what follows when the owner did not approve', () => {
      const [issue] = tell({ approve: 'failure', prepare: 'skipped', checks: 'skipped', build: 'skipped', publish: 'skipped', stores: 'skipped' });
      expect(issue).toContain('was not approved');
    });

    it.each(['failure', 'cancelled'])('opens an issue when the stores job ends in %s', (result) => {
      expect(tell({ plan: 'skipped', stores: result })[0]).toMatch(/^issue create --title A store needs you/);
    });

    it('passes on what a store said', () => {
      expect(tell({ plan: 'skipped' }, { problems: '- Firefox Add-ons: rejected' })).toEqual([
        'issue create --title A store needs you --body - Firefox Add-ons: rejected --assignee owner',
      ]);
    });
  });
});
