## Agent skills

### Issue tracker

Issues live in GitHub Issues (CPT-Dawn/Chrono), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Default vocabulary: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.

### Real-browser check

To verify a change on live YouTube in headless Chromium and Firefox, see `docs/agents/real-browser-check.md`.

### Releases

`.github/workflows/release.yml` releases by itself every Wednesday when the packages differ from the last release's. The commits under `src/`, `public/`, `wxt.config.ts`, `package.json`, `bun.lock` and `patches/` decide the version and are the release notes users read: `feat:` is a minor, everything else a patch. The commits a squash lists in its body count too. Users read none with an internal scope such as `fix(ci):` or `fix(release):` (`INTERNAL` in `scripts/release/release.ts`), so scope a change to the repo itself that way. A `!` type or a `BREAKING` marker in any commit since the last release, even a reverted one, makes a major that waits for the owner, and so do a manifest that asks for other permissions, hosts, pages or browser versions, and a tag whose GitHub Release someone deleted. Leave the version in `package.json` alone. `gh workflow run release.yml` releases now; `-f dry_run=true` rehearses; `-f tag=vX.Y.Z` sends an existing release to the stores, if the workflow built it.

<!-- gantry:begin: gantry init writes this section; edit outside it -->
## Gantry

- Agent-first: agents write, review, land and maintain the code here. The owner decides what the product does and does not read the code, so what no check proves, nobody has checked. A rule that matters is a check whose failure says the fix, and prose holds only what a check can't.
- The next agent starts cold and copies the code it finds. Keep one way to do each thing: a change moves every caller, deletes the path it replaces, and corrects the docs and comments that describe it. Keep an old path only for released builds, saved data or outside users that need it, and say which.
- Tests: take the expected value from the spec, never from what the code returns, and see each new test fail without its change. Loosening, skipping or deleting a check to get to green needs a reason from the spec, in the commit.
- Gate: `bun run typecheck && bun run test`
- Verify: `bun run typecheck && bun run test`
- Work is done when the gate passes. The verify is the full run: once, after review, before the push.
- Hooks: Gantry's hooks watch every tool call. A command they refuse says why: do what it says, never work around it.
- Lab: this repo declares no stacks or devices, so it takes no devlab lease.
<!-- gantry:end -->
