# Release Archive

> **Status:** current (phase 7, T7.4, 2026-12-16). How BroLoader releases are
> recorded here. Code: [`../../tools/changelog.mjs`](../../tools/changelog.mjs)
> (T7.1 — version and changelog functions),
> [`../../tools/package.mjs`](../../tools/package.mjs) (T7.2 — zip archives),
> [`../../tools/release.mjs`](../../tools/release.mjs) (T7.2 — the release
> scenario) and
> [`../../.github/workflows/release.yml`](../../.github/workflows/release.yml)
> (T7.3 — tag-triggered build and publish) exist; so do the OpenCode
> commands [`../../.opencode/commands/release.md`](../../.opencode/commands/release.md)
> and [`../../.opencode/commands/release_patch.md`](../../.opencode/commands/release_patch.md)
> (T7.4).

## What lives where

| File | Content |
|---|---|
| [`../../CHANGELOG.md`](../../CHANGELOG.md) | only `## [Unreleased]` — the entries of the work in progress, written in English |
| [`0.x.md`](0.x.md) | condensed English history of the pre-1.0 line, 0.1.0–0.8.1 |
| `vX.Y.Z.md` | the release notes of one release (SemVer, `v` prefix, as the tag) |

One file per release, named exactly like the tag: `v1.0.0.md`, `v1.0.1.md`, …
The name matters — the GitHub Actions workflow uses it as the release body
(`body_path: docs/releases/${{ github.ref_name }}.md`), so a mismatch means an
empty release body.

## The 0.x line

Versions 0.1.0–0.8.1 were the private build-up: no tags, no GitHub Releases, one
`CHANGELOG.md` carrying the whole story. When the multi-site refactor began, that
history was condensed into [`0.x.md`](0.x.md) — dates, what changed, the
verification numbers of the time and the deviations from the plan — and
`CHANGELOG.md` was reset to a single empty `Unreleased`. The 0.x line keeps one
file on purpose: per-version files for it would say no more than the summaries
do.

## Release notes format — `vX.Y.Z.md`

Written by the release command (`archiveRelease(version, notes)` in
`tools/changelog.mjs`), from the `## [Unreleased]` body at the moment of the
release. English, Keep a Changelog headings, no dates inside (the date is the
file name and the tag).

```md
# v1.0.0

One paragraph: what this release is.

### Added

- …

### Changed

- …

### Fixed

- …

## Verification

- `npm test` — N/N, `web-ext lint` — 0 errors.
- `verify:release` — 20/20; `dist/chrome` X,МБ / `dist/firefox` Y,МБ.
- Browser runs: Chromium …, Firefox ….
```

Rules:

- Entries are user-visible facts, not commits. Internal splits (renames,
  adapters, build plumbing) belong in one line or in the paragraph, not in a
  bullet each.
- The `## Verification` section is what makes a release acceptable without
  re-running anything: gates, package sizes, browser runs.
- Wallet addresses, tokens, cookies and full video titles are never quoted here
  (the same redaction rule as the journal, `AGENTS.md` §10.1).

## Lifecycle

1. Work accumulates in `CHANGELOG.md` under `## [Unreleased]`; the version in
   `package.json` does not move.
2. `/release` (major) or `/release_patch` (patch) runs the checks, bumps the
   version, writes `docs/releases/vX.Y.Z.md` from `Unreleased`, commits
   `chore(release): vX.Y.Z`, tags `vX.Y.Z` and pushes.
3. GitHub Actions builds `dist/chrome` and `dist/firefox`, packages the two zip
   archives (`tools/package.mjs`, T7.2) and publishes the GitHub Release with
   `vX.Y.Z.md` as the body.
4. Only after the workflow succeeds is `CHANGELOG.md` reset to the header plus an
   empty `Unreleased` and committed. If the workflow failed, `Unreleased` is left
   untouched and the tag is not deleted without an explicit decision.

`tools/release.mjs` also takes `--dry-run` (checks and gates run for real, but
nothing is written or pushed — only the plan is printed) and `--no-wait` (stops
after the tag push; the CHANGELOG reset is then manual —
`node tools/changelog.mjs reset`, commit and push).

Tags are created by the release commands only — no manual `git tag` or
`git push` (`AGENTS.md` §14.4).
