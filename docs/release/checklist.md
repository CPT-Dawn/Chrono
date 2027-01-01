# Release checklist

Releases go out by themselves once their checks pass (`.github/workflows/release.yml`), except three kinds whose run waits on GitHub for the owner's approval: a **major** version, one whose manifest asks for other permissions, hosts, pages or browser versions, and one that brings back a version whose GitHub Release was deleted. Run this yourself before you approve one. Do every check in both **Chrome** and **Firefox**, using the builds `bun run package` makes: load `.output/chrome-mv3` unpacked in `chrome://extensions`, and `.output/firefox-mv3/manifest.json` as a temporary add-on in `about:debugging`.

## Before you start

- [ ] `bun run typecheck` and `bun run test` pass.
- [ ] While the run waits, the code still carries the last release's version. Check out the commit the run names and give it the new version yourself, as the run does after the approval: `bun scripts/release/release.ts prepare <version> /tmp/notes.md`, with the version from the run's summary (skip this for a tag that exists: check the tag out instead). Don't commit it, and undo it with `git restore .` at the end.
- [ ] `bun run package` succeeds and `web-ext lint` reports 0 errors.
- [ ] These seven chrono.cptdawn.dev URLs are live and go where they should:
  - [ ] https://chrono.cptdawn.dev/ (homepage)
  - [ ] https://chrono.cptdawn.dev/welcome
  - [ ] https://chrono.cptdawn.dev/whats-new
  - [ ] https://chrono.cptdawn.dev/help
  - [ ] https://chrono.cptdawn.dev/tip
  - [ ] https://chrono.cptdawn.dev/goodbye
  - [ ] https://chrono.cptdawn.dev/privacy

## Checks in Chrome and Firefox

YouTube serves two players, legacy and Delhi (the redesign). Check both where you can get them; another account or profile often gets the other one.

- [ ] **Legacy player**: the Panel, remaining, finish time, speed − / + and the Player badge all work.
- [ ] **Delhi player**: the same.
- [ ] **Background tabs**: middle-click several videos from the home page or subscriptions. Each tab shows the Panel when you switch to it, without reloading.
- [ ] **In-page navigation**: click from one video to another. The Panel moves to the new video at once, with no leftover times and never two Panels.
- [ ] **Chapters**: on a video with chapters, the Chapter scope follows the playhead. On one without, it's hidden.
- [ ] **Playlists**: the Playlist scope's remaining and finish time are right on
  - [ ] a long playlist (100+ entries),
  - [ ] a Mix,
  - [ ] a playlist with shuffle on.
- [ ] **Live**: on a live stream, Chrono shows no wrong remaining or finish time.
- [ ] **Ads**: Chrono pauses during an ad break and picks up again when the video resumes.
- [ ] **Playlist summary**: on a playlist page, the line shows content time, watch time at your speed and the number of unavailable entries.
- [ ] **Speed sync**: changing speed in YouTube's menu updates Chrono, and Chrono's − / + changes YouTube's speed.
- [ ] **Above 2×**: + keeps going past 2× and stops at 4×. The video really plays faster, the times follow, and picking a speed in YouTube's menu takes over again.
- [ ] **Light / dark**: switch YouTube's theme. The Panel follows.
- [ ] **Theater** and **fullscreen**: the Panel and the Player badge behave in both.
- [ ] **Popup and ⋮ menu**: settings save, and "Support Chrono" and "Get help" open the right chrono.cptdawn.dev pages. "Get help" pre-fills the version, browser and OS; "Report it" also adds `player`, `layout` and `failed`, and neither carries a video ID, title or address.
- [ ] **Install**: a fresh install opens the welcome page.
- [ ] **Update**: updating from the previous release opens the what's-new page on a major update, and nothing on a minor one.
- [ ] **Uninstall**: uninstalling opens the goodbye page.

## Publish

- [ ] Approve the waiting run. It tags the release, publishes it on GitHub with the three zips, and sends them to both stores.
- [ ] If the listing text in [store-listing.md](store-listing.md) changed, change it in both stores by hand. The workflow never touches it.
