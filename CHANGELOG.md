# Changelog

## [1.4.24] - 2026-12-18

### Fixed

- Keep the per-attempt request timeout armed until the vision response body is consumed, so a stalled response body now fails with the existing timeout error instead of hanging past `requestTimeoutMs`. Caller aborts during a body read still report cancellation, and invalid JSON responses keep their existing error.

## [1.4.23] - 2026-12-18

### Fixed

- Bound `/glm-vision:check` probe fan-out to at most 2 models in flight at a time, so a default 5-model check no longer bursts the Coding Plan endpoint.
- Report `429` rate limits and `5xx` responses as serving problems (not model-unavailable verdicts), so temporary throttling or outages no longer read like a rejected model. `docs/usage.md` now documents the bounded concurrency and the serving-problem verdict lines.

## [1.4.22] - 2026-12-16

### Fixed

- Report a config or cache write failure from `/glm-vision:*` commands as `glm-vision: could not save <path>: <underlying message>`, restore the unsaved in-memory setting, and keep the previous on-disk value. For `/glm-vision:cache-max <n>`, keep the saved `cacheMaxEntries` value but warn when cache pruning could not be written.

## [1.4.21] - 2026-12-16

### Fixed

- Mark a Z.AI vision response that stops with `finish_reason: "length"` as truncated instead of returning it as a complete description, and do not write that truncated answer to the response cache so a later read can retry.

## [1.4.20] - 2026-12-13

### Documentation

- Match the README `/glm-vision:cache-status` row to the registered command description and actual output: the command shows cache status and the cache file path.
- Refresh the pinned install example to `glm-vision@1.4.20` so it stays in sync with `package.json`.

## [1.4.19] - 2026-12-08

### Fixed

- List `/glm-vision:cache-max` in the unknown-cache-subcommand help so a mistyped `cache` subcommand names every registered cache command instead of hiding the max-entries one. Invalid `cache max` input (`0`, a negative number, a non-integer, or a missing value) still reports `Usage: /glm-vision:cache-max <positive integer>` and leaves `cacheMaxEntries` and the cache file untouched; regression cases added in `tests/index.test.ts`.

## [1.4.18] - 2026-12-07

### Fixed

- Bound each `/glm-vision:check` model probe with its own deadline through `createTimeoutSignal` and the configured request timeout (`/glm-vision:timeout`, default 30s), so a connection that never answers can no longer hang the whole report. A timed-out probe reports `NO <model>: timed out after <N>s (no response)` without retrying, other models keep their verdicts and requested order, and a caller abort still reports cancellation. Regression cases added in `tests/check-command.test.ts`; `docs/usage.md` documents the timeout verdict.

## [1.4.17] - 2026-12-05

### Fixed

- Write the config and response cache through a sibling temp file and rename (`writeJsonAtomically`) so a failure mid-write can no longer truncate `~/.pi/glm-vision.json` or `~/.pi/glm-vision-cache.json` into a 0-byte or half-written file that silently resets settings or drops the whole cache. On-disk JSON content is unchanged, a failed write removes its temp file, and a failing cache write still returns the vision description. Regression cases added in `tests/index.test.ts` and `tests/response-cache.test.ts`.

## [1.4.16] - 2026-12-05

### Fixed

- Keep truncated Z.AI error text well-formed: `explainHttpError` (500 characters) and the `/glm-vision:check` probe line (160 characters) now drop an emoji or other supplementary character whole when the cutoff would split its surrogate pair, instead of emitting a lone half-character. ASCII truncation budgets and whitespace collapsing are unchanged; regression cases added in `tests/http-retry.test.ts` and `tests/check-command.test.ts`.

## [1.4.15] - 2026-12-04

### Fixed

- Report the value actually stored in the invalid-`maxImages` config warning (e.g. `Using 1.` for `0`, `Using 2.` for `2.9`) instead of always naming the default `4`; non-number values still report the default. Add regression cases in `tests/config-warning.test.ts` asserting the warning text and the resolved `maxImages` agree.

## [1.4.14] - 2026-12-03

### Documentation

- List every registered colon command in the README command table and link the preset and model shortcuts to the `docs/usage.md` sections that document them.
- Replace the dated pinning heads-up with a one-line rule that the pinned version must already be published, and drop the template setup checklist from the Maintainer docs.
- Add `tests/readme-commands.test.ts` so the README table and the registered aliases cannot drift apart again.

## [1.4.13] - 2026-11-15

### Fixed

- Report a caller cancellation as `Z.AI request was cancelled` instead of `request cancelled`, and stop retrying once the caller's signal aborts during backoff.

### Added

- Cover the Z.AI retry contract in `tests/http-retry.test.ts`: retry-then-success, non-retryable `400`/`401`/`403`/`404` messages, retryable statuses exhausting 3 attempts with the 500ms/1000ms backoff, error-body precedence, timeout, cancellation, and empty-response handling.

### Documentation

- Note next to the README install pin that `1.4.13` only becomes installable after a maintainer runs the `Auto Release` workflow; until then `1.4.12` stays the newest published version.

## [1.4.12] - 2026-11-07

### Changed

- Update the exact development Pi SDK pins to 1.5.0 and verify glm-vision in the actual Pi host.

## [1.4.11] - 2026-11-07

### Fixed

- Preserve caught errors as `cause` when reporting failed requests and invalid JSON.

## [1.4.10] - 2026-11-05

### Changed

- Resolve the Pi SDK versions the behavior smoke harness expects from the `package.json` pin instead of a hard-coded `1.2.0` map, so a dependency bump no longer fails CI on a stale version literal.
- Update the development Pi SDK to 1.4.0 and re-verify extension behavior against it in a real Pi host.

## [1.4.9] - 2026-10-26

### Changed

- Pin Pi SDK 1.2.0 for development and verify extension behavior in a real Pi host.

## 1.4.7 - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish

## 1.4.6 - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish

## 1.4.5 - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish

## 1.4.4 - 2026-09-27

- chore: periodic patch bump after 7+ days without npm publish

All notable user-facing changes to glm-vision are documented here.

This project follows [Semantic Versioning](https://semver.org/) for public package releases:

- **MAJOR** version: incompatible configuration, command, package, or runtime behavior changes.
- **MINOR** version: backwards-compatible features, new supported models, or new commands.
- **PATCH** version: backwards-compatible bug fixes, documentation fixes, and internal maintenance.

## [1.4.8] - 2026-09-30

### Changed

- Update `@earendil-works/pi-*` dependencies to `0.99.1`.

## [Unreleased]

### Changed

- Split the TypeScript development toolchain: `tsc` is now TypeScript 7.0.2 via the documented `@typescript/native` alias, while the `typescript` peer used by `typescript-eslint` stays on the TypeScript 6.0 API (`npm:@typescript/typescript6`). TypeScript 7.0 ships no compiler API, so `typescript-eslint` refuses to load when `typescript` resolves to 7.x.

## [1.4.3] - 2026-08-22

### Changed

- Merge the 2026-08-22 managed OSS dependency and maintenance PR batch.

### Added

- Configurable Z.AI request timeout: `requestTimeoutMs` in `~/.pi/glm-vision.json` (default `30000`, clamped to `1000`-`600000`) and the `/glm-vision:timeout` / `/glm-vision:timeout <seconds>` commands. Dense screenshots can take GLM vision models longer than the previous hard-coded 30-second limit to describe.

### Changed

- Bump package version to `1.4.2` for the next patch release.

- Add Buy Me a Coffee sponsor button to README and native GitHub funding link via `.github/FUNDING.yml`.

## [1.4.0] - 2026-06-08

### Added

- Selection-driven `/glm-vision:model` and `/glm-vision:mode` commands using the Pi TUI picker.

### Changed

- README, usage guide, release checklist, and bug-report template now document colon commands as the primary UX; legacy space forms remain compatibility-only.

## [1.3.0] - 2026-06-03

### Added

- Colon flat Pi commands for glm-vision actions (`/glm-vision:status`, `/glm-vision:on`, cache controls, prompt presets, and related aliases) while keeping legacy `/glm-vision` space dispatch for one release.

## [1.2.2] - 2026-06-02

### Fixed

- Dispatch npm publishing explicitly after the auto-release workflow creates a tag and GitHub Release.

## [1.2.0] - 2026-05-26

### Added
- Multi-image support with conflict resolution.
- Upstream model watch command.
- GLM vision Coding Plan check command.
- Prompt presets and vision response cache.
- Expanded README examples for UI screenshot review, OCR, diagram reading, and error-image diagnosis.
- Troubleshooting guidance for model selection, z.ai authentication, incomplete OCR, and forwarded images.
- Release process documentation and GitHub issue templates.
- Trusted npm publishing CI.

### Changed
- Updated test expectations for glm-4.6v-flashx and glm-5v-turbo models.
- Normalized npm repository URL.
- Hardened GLM vision config and API error handling.

## [1.0.2] - 2026-05-20

### Changed

- Current package version. See Git history and npm package metadata for release details.

## Release note template

Use this template when preparing a GitHub release or npm release note:

```markdown
## glm-vision vX.Y.Z

### Summary

One or two sentences describing why this release exists.

### Added

- New user-visible capabilities.

### Changed

- Behavior, documentation, or model support changes.

### Fixed

- Bugs fixed in this release.

### Upgrade notes

- Required user or maintainer actions. Write "None" when not needed.

### Verification

- Commands or manual checks performed before publishing.
```

