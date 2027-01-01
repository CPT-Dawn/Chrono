/**
 * Brings the Chrome Web Store and Firefox Add-ons up to a release that is on
 * GitHub. It asks each store what it has first, so running it again is safe:
 * a version that is live or in review is left alone.
 *
 *   bun scripts/release/stores.ts TAG DIRECTORY
 *     DIRECTORY holds the release's three zips. NOTES holds the release's text.
 *     RESEND=true sends a version again whose review the Chrome Web Store
 *     rejected, or that was cancelled.
 *
 * Only packages that release.yml built on main leave here: GitHub attests to
 * those, and anyone who can push could make a release of something else. A
 * release built any other way stays out of the stores, and the run summary says
 * so.
 *
 * A store without credentials is skipped, and named in the "unset" output. What
 * else needs the owner goes to the "problems" output. The workflow turns each
 * into an issue, and closes it when the output is empty again. This needs no installed package, so no dependency runs near a key.
 *
 * https://developer.chrome.com/docs/webstore/using-api
 * https://mozilla.github.io/addons-server/topics/api/addons.html
 */
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareVersions, type Config, NOTES_END, readConfig } from './release';

export interface Outcome {
  store: string;
  /** False when the owner has to do something. */
  ok: boolean;
  text: string;
  /** None of its credentials are set. */
  unset?: true;
}
export interface Release {
  version: string;
  config: Config;
  chromeZip: Blob;
  firefoxZip: Blob;
  sourcesZip: Blob;
  /** The GitHub Release's text. */
  notes: string;
  /** Send a version again whose Chrome review was rejected or cancelled. */
  resend: boolean;
}
export type Http = (url: string, init?: RequestInit) => Promise<Response>;

const CHROME = 'Chrome Web Store';
const FIREFOX = 'Firefox Add-ons';
const POLL_MS = 5_000;
const POLLS = 120;

/** Calls an API and returns its JSON. An error carries what the store answered. */
async function call(http: Http, url: string, init: RequestInit): Promise<any> {
  const response = await http(url, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${init.method ?? 'GET'} ${new URL(url).pathname} answered ${response.status}: ${text.slice(0, 1500)}`);
  }
  return text ? JSON.parse(text) : {};
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function sendToChrome(
  release: Release,
  access: { token: string; publisherId: string },
  http: Http = fetch,
  wait = pause,
): Promise<Outcome> {
  const { version, config } = release;
  const item = `v2/publishers/${access.publisherId}/items/${config.chromeId}`;
  const dashboard = `https://chrome.google.com/webstore/devconsole/${access.publisherId}/${config.chromeId}/edit`;
  const headers = { Authorization: `Bearer ${access.token}` };
  const api = (path: string, init: RequestInit = {}) =>
    call(http, `https://chromewebstore.googleapis.com/${path}`, { ...init, headers: { ...headers, ...init.headers } });
  const versionOf = (revision: any): string => revision?.distributionChannels?.[0]?.crxVersion ?? '0';

  const status = await api(`${item}:fetchStatus`);
  const published = versionOf(status.publishedItemRevisionStatus);
  const submitted = versionOf(status.submittedItemRevisionStatus);
  const state = status.submittedItemRevisionStatus?.state;
  if (status.takenDown || status.warned) {
    return { store: CHROME, ok: false, text: `has a policy ${status.takenDown ? 'takedown' : 'warning'} on ${config.name}, so ${version} was not sent. Read it in the [dashboard](${dashboard}).` };
  }
  if (compareVersions(published, version) >= 0) return { store: CHROME, ok: true, text: `${published} is live.` };
  if (compareVersions(submitted, version) >= 0) {
    if (state === 'PENDING_REVIEW') return { store: CHROME, ok: true, text: `${submitted} is in review.` };
    if (state === 'STAGED') return { store: CHROME, ok: false, text: `approved ${submitted}, which waits for a click on Publish in the [dashboard](${dashboard}).` };
    if (!release.resend) {
      const what = state === 'REJECTED' ? `rejected ${submitted}. The reason is in Google's email and` : `no longer reviews ${submitted} (${state ?? 'no state'}). Look`;
      return { store: CHROME, ok: false, text: `${what} in the [dashboard](${dashboard}). To send it again: \`gh workflow run release.yml -f tag=v${version}\`.` };
    }
  } else if (state === 'PENDING_REVIEW') {
    // The store reviews one version at a time, and this one replaces that one.
    await api(`${item}:cancelSubmission`, { method: 'POST' });
  }

  let upload = (await api(`upload/${item}:upload`, { method: 'POST', body: release.chromeZip })).uploadState;
  for (let i = 0; upload === 'IN_PROGRESS' && i < POLLS; i++) {
    await wait(POLL_MS);
    upload = (await api(`${item}:fetchStatus`)).lastAsyncUploadState;
  }
  if (upload !== 'SUCCEEDED') return { store: CHROME, ok: false, text: `did not take the ${version} package (upload ${upload}). Look in the [dashboard](${dashboard}).` };
  await api(`${item}:publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publishType: 'DEFAULT_PUBLISH' }),
  });
  return { store: CHROME, ok: true, text: `${version} was sent for review.` };
}

/** Firefox Add-ons takes a token of at most five minutes, signed with the key's secret. */
export function firefoxToken(issuer: string, secret: string, now = Date.now()): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(now / 1000);
  const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ iss: issuer, jti: randomUUID(), iat, exp: iat + 120 })}`;
  return `${unsigned}.${createHmac('sha256', secret).update(unsigned).digest('base64url')}`;
}

/** What a viewer reads on Firefox Add-ons: plain text, and only from a release this workflow wrote. */
export function firefoxNotes(body: string): string | null {
  const end = body.indexOf(NOTES_END);
  return end < 0 ? null : body.slice(0, end).replace(/^### (.+)$/gm, '$1:').trim();
}

export async function sendToFirefox(
  release: Release,
  access: { issuer: string; secret: string },
  http: Http = fetch,
  wait = pause,
): Promise<Outcome> {
  const { version, config } = release;
  const api = (path: string, init: RequestInit = {}) =>
    call(http, `https://addons.mozilla.org/api/v5/addons/${path}`, {
      ...init,
      headers: { Authorization: `JWT ${firefoxToken(access.issuer, access.secret)}`, ...init.headers },
    });
  const versions = `addon/${encodeURIComponent(config.firefoxId)}/versions/`;
  const hub = 'https://addons.mozilla.org/developers/addons';

  // In a request of its own: the one that carries the source can't hold them.
  const sendNotes = async (id: number) => {
    const notes = firefoxNotes(release.notes);
    if (!notes) return;
    await api(`${versions}${id}/`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ release_notes: { 'en-US': notes } }),
    });
  };

  const existing = await http(`https://addons.mozilla.org/api/v5/addons/${versions}v${version}/`, {
    headers: { Authorization: `JWT ${firefoxToken(access.issuer, access.secret)}` },
  });
  if (existing.ok) {
    const found = await existing.json();
    const status = found.file?.status;
    if (status === 'public' || status === 'unreviewed') {
      // An earlier run may have stopped between the version and its notes.
      if (!Object.values(found.release_notes ?? {}).some(Boolean)) await sendNotes(found.id);
      return { store: FIREFOX, ok: true, text: `${version} is ${status === 'public' ? 'live' : 'in review'}.` };
    }
    return { store: FIREFOX, ok: false, text: `rejected or disabled ${version}. The reason is in the [developer hub](${hub}) and in Mozilla's email. A version number can't be sent twice, so the fix goes out as the next release.` };
  }
  if (existing.status !== 404) throw new Error(`GET ${versions}v${version}/ answered ${existing.status}: ${(await existing.text()).slice(0, 1500)}`);

  const file = new FormData();
  file.set('channel', 'listed');
  file.set('upload', release.firefoxZip, 'firefox.zip');
  let upload = await api('upload/', { method: 'POST', body: file });
  for (let i = 0; !upload.processed && i < POLLS; i++) {
    await wait(POLL_MS);
    upload = await api(`upload/${upload.uuid}/`);
  }
  if (!upload.valid) {
    const messages = (upload.validation?.messages ?? []).filter((message: any) => message.type === 'error').map((message: any) => message.message);
    return { store: FIREFOX, ok: false, text: `did not accept the ${version} package: ${messages.join('; ') || (upload.processed ? 'no reason given' : 'its validation did not finish')}.` };
  }

  // One request, so a version never exists without its source. The zip's
  // application compatibility comes from the manifest.
  const submission = new FormData();
  submission.set('upload', upload.uuid);
  submission.set('source', release.sourcesZip, 'sources.zip');
  submission.set('approval_notes', config.reviewerNotes);
  const created = await api(versions, { method: 'POST', body: submission });
  await sendNotes(created.id);
  return { store: FIREFOX, ok: true, text: `${version} was sent for review.` };
}

/** What keeps a store from being used: some or all of its credentials are not set. */
export function lacking(store: string, credentials: Record<string, string | undefined>): Outcome | null {
  const names = Object.keys(credentials);
  const missing = names.filter((name) => !credentials[name]);
  if (missing.length === 0) return null;
  if (missing.length < names.length) return { store, ok: false, text: `not sent: ${missing.join(', ')} is missing in the "stores" environment.` };
  return { store, ok: true, unset: true, text: `**not sent: no credentials.** Set ${missing.join(', ')} in the "stores" environment to turn this on.` };
}

/** Runs one store's turn, so that one store's trouble never stops the other. */
export async function attempt(store: string, send: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await send();
  } catch (error) {
    return { store, ok: false, text: `could not be updated. ${error instanceof Error ? error.message : error}` };
  }
}

export type Run = (command: string, args: string[]) => string;
const execute: Run = (command, args) => execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

/**
 * Why these packages must not go to a store, or null when they may. They have
 * to be what release.yml built on main, and of the version the tag names.
 */
export function refusal(files: Record<'chrome' | 'firefox' | 'sources', string>, { version, notes, repo }: { version: string; notes: string; repo: string }, run: Run = execute): Outcome | null {
  const store = 'Both stores';
  for (const file of Object.values(files)) {
    try {
      run('gh', [
        'attestation', 'verify', file,
        '--repo', repo,
        '--cert-identity', `https://github.com/${repo}/.github/workflows/release.yml@refs/heads/main`,
        '--source-ref', 'refs/heads/main',
        '--deny-self-hosted-runners',
      ]);
    } catch {
      // A release this workflow wrote has to verify. Another one was built by hand.
      return notes.includes(NOTES_END)
        ? { store, ok: false, text: `got nothing: GitHub's attestation for ${basename(file)} did not verify. Someone may have replaced it, or GitHub did not answer: see this run's log.` }
        : { store, ok: true, text: `**not sent: ${version} was not built by the release workflow on main**, and nothing else goes to the stores. The next release will.` };
    }
  }
  for (const [kind, file] of Object.entries(files)) {
    const holds = JSON.parse(run('unzip', ['-p', file, kind === 'sources' ? 'package.json' : 'manifest.json'])).version;
    if (holds !== version) return { store, ok: false, text: `got nothing: ${basename(file)} holds version ${holds}, not ${version}.` };
  }
  return null;
}

export async function main([tag = '', directory = '']: string[], env: NodeJS.ProcessEnv, run: Run = execute, http: Http = fetch, wait = pause) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || !directory) throw new Error('Usage: stores.ts vX.Y.Z DIRECTORY');
  const version = tag.slice(1);
  const config = readConfig();
  const notes = env.NOTES ?? '';
  const { name } = JSON.parse(readFileSync('package.json', 'utf8'));
  const path = (kind: string) => join(directory, `${name}-${version}-${kind}.zip`);
  const files = { chrome: path('chrome'), firefox: path('firefox'), sources: path('sources') };

  const { CWS_PUBLISHER_ID, GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_SERVICE_ACCOUNT, AMO_JWT_ISSUER, AMO_JWT_SECRET } = env;
  const chromeLacks = lacking(CHROME, { CWS_PUBLISHER_ID, GCP_WORKLOAD_IDENTITY_PROVIDER, GCP_SERVICE_ACCOUNT });
  const firefoxLacks = lacking(FIREFOX, { AMO_JWT_ISSUER, AMO_JWT_SECRET });

  const send = async () => {
    const zip = (file: string) => new Blob([readFileSync(file)], { type: 'application/zip' });
    const release: Release = {
      version,
      config,
      chromeZip: zip(files.chrome),
      firefoxZip: zip(files.firefox),
      sourcesZip: zip(files.sources),
      notes,
      resend: env.RESEND === 'true',
    };
    return [
      chromeLacks ??
        (await attempt(CHROME, async () => {
          if (!env.CWS_TOKEN) throw new Error('Google refused the sign-in: see the "Sign in to Google" step of this run.');
          return sendToChrome(release, { token: env.CWS_TOKEN, publisherId: CWS_PUBLISHER_ID! }, http, wait);
        })),
      firefoxLacks ??
        (await attempt(FIREFOX, () => sendToFirefox(release, { issuer: AMO_JWT_ISSUER!, secret: AMO_JWT_SECRET! }, http, wait))),
    ];
  };
  const refused = refusal(files, { version, notes, repo: config.repo }, run);
  // Missing credentials are the owner's to set whatever this release is like.
  const outcomes = refused ? [refused, chromeLacks, firefoxLacks].filter((outcome) => outcome !== null) : await send();

  const lines = (list: Outcome[]) => list.map(({ store, text }) => `- ${store}: ${text}`).join('\n');
  const summary = `## ${config.name} ${version} in the stores\n\n${lines(outcomes)}\n`;
  console.log(summary);
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary);
  if (env.GITHUB_OUTPUT) {
    const output = (key: string, list: Outcome[]) => {
      const end = randomUUID();
      appendFileSync(env.GITHUB_OUTPUT!, `${key}<<${end}\n${lines(list)}\n${end}\n`);
    };
    output('problems', outcomes.filter(({ ok }) => !ok));
    output('unset', outcomes.filter(({ unset }) => unset));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2), process.env);
}
