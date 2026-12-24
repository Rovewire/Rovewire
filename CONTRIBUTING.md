# Contributing to Rovewire

Thank you for contributing to [Rovewire](https://github.com/Rovewire/Rovewire), the desktop workbench for local AI coding agents.

## Repository layout

- `crates/` — Rust core services and Gateway.
- `packages/` — shared protocol and UI packages (`packages/ui/`).
- `apps/web/` — browser-based workbench interface.
- `apps/desktop/{shared,windows,macos,linux,harmonyos}/` — desktop launcher and platform shells; `apps/desktop/shared/` holds cross-platform service code.
- `scripts/distribution/` — release packaging and verification scripts (see `scripts/distribution/README.md`).
- `.github/workflows/` — dependency policy and other CI workflows.

## Engineering rules

1. **Cross-platform first:** Consider Windows, macOS, and Linux path, process, and filesystem behavior. Platform-specific code belongs in its platform shell or explicit platform modules.
2. **Deterministic tests (no fixed `sleep`):** Synchronize asynchronous tests with protocol events, barriers, or condition gates rather than fixed delays.
3. **No secrets or private user data:** Never commit tokens, credentials, private host directories, or real private session transcripts.
4. **Self-contained public docs:** Documentation and comments in this repository must be self-contained or link only to public repositories.
5. **Dependencies:** Do not add new dependencies without explaining why they are needed and how they affect the lockfiles, build, and license policy (`dependency-policy.yml`).
6. **PR conventions:** Use PR titles in the form `<type>: <description>` with matching labels (e.g. `feature` for features), and write accurate verification steps in the PR body. Keep commit messages concise and in English using Conventional Commits prefixes (`feat:`, `fix:`, `docs:`, `chore:`, etc.).

## Local verification

Run checks relevant to your change before opening a PR:

```sh
cargo fmt --all -- --check
cargo test --locked --workspace
node --test apps/desktop/shared/service/*.test.mjs packages/ui/*.test.mjs
```

For Windows x64 portable packaging and verification, follow [scripts/distribution/README.md](scripts/distribution/README.md).
## Release versioning and automated releases

All Rovewire product releases use a six-part release version:

```text
<super-major>.<major>.<minor>.<YY>.<MMDD>.<N>
```

| Position | Meaning | How it is set |
| --- | --- | --- |
| 1 | Super-major version (new generation / fundamental changes) | Manually via `base_version` in `release.config.json` |
| 2 | Major version (large feature milestones) | Manually via `base_version` in `release.config.json` |
| 3 | Minor version (small feature or maintenance milestones) | Manually via `base_version` in `release.config.json` |
| 4 | Release year as two digits (`YY`, e.g. `26` for 2026) | Automatic from the release date in `Asia/Shanghai` |
| 5 | Month and day (`MMDD`, e.g. `1224` for December 24) | Automatic from the release date in `Asia/Shanghai` |
| 6 | Sequence number of that day's release (1, 2, ...) | Automatic: highest `N` already tagged for that day + 1 |

Examples with `base_version` set to `0.0.1`:

- First release on 2026-12-24: `0.0.1.26.1224.1`
- Second release on 2026-12-24: `0.0.1.26.1224.2`
- First release on 2026-12-25: `0.0.1.26.1225.1`

Rules:

- Only edit `base_version` in `release.config.json` when you want to advance positions 1–3. Positions 4–6 are computed by the GitHub Actions release workflow; never edit or hardcode dates or daily counters manually.
- Sequence number `N` is counted from existing release tags for the current date, so releases on different days never collide and re-running a release on the same day never reuses a published version.
- Release tags are immutable once published. If a release has a defect, publish a new release with the next sequence number instead of overwriting an existing tag or release.
- The Adapter release uses the same six-part version as the desktop release: `adapter_version` is the full `release_version` (for example `0.0.1.26.1224.1`), not a three-part suffix. The Adapter summary release tag is `v<release_version>`, and its integration archive is `rovewire-integration-v<release_version>.zip`.

### Automated release notes (English commits to Chinese + English notes)

Release notes are generated automatically by GitHub Actions. You do not need to write release notes by hand, but commit messages and PR titles should follow **Conventional Commits** (`feat:`, `fix:`, `perf:`, `refactor:`, `docs:`, `chore:`, etc.) in English so commits can be grouped accurately.

How the automation works:

1. **Collect commits and PRs:** The workflow collects all commits since the previous published release tag and their associated pull request numbers and links.
2. **Build English release notes:** Commits are grouped by Conventional Commits prefix (Features, Bug Fixes, Performance, Documentation, Maintenance) with short commit hashes and PR links preserved.
3. **Produce the Chinese notes automatically:** The workflow calls **GitHub Models** (enabled via the built-in `models: read` workflow permission using `GITHUB_TOKEN`, so no separate paid API key secret is required) to translate and summarize the English notes into clear Simplified Chinese. Trivial maintenance commits (such as formatting or typo-only changes) are merged into one summary bullet, while user-facing features and fixes are highlighted with their PR references.
4. **Release page layout and artifacts:** The release body starts with a language index line (`English` / `简体中文` anchor links), followed by **English release notes** on top (starting with `Platform: Windows AMD64 (x64)`) and **简体中文更新说明** below (starting with `适用平台：Windows AMD64（x64）`). The standalone files `CHANGELOG.md` (English) and `CHANGELOG.zh-CN.md` (Simplified Chinese) are also attached to the release for download. The workflow writes these as release artifacts and does not auto-commit changelogs back to `main` (avoiding recursive workflow triggers and branch-protection issues).
5. **Non-blocking fallback:** Release notes generation never blocks a release. If the GitHub Models endpoint is rate-limited, times out, or is unavailable, the workflow automatically falls back to a rule-based Chinese template with the grouped English commit entries so the release still completes.

### Desktop release workflow

- Desktop release workflow: `.github/workflows/release.yml` (runs on `windows-2022` with MSVC to build the Rust launcher and Gateway and assemble the portable ZIP). Production publishing requires manual `workflow_dispatch` with `dry_run=false`; preflight runs use `dry_run=true`.
- The release workflow downloads and verifies the locked Node.js runtime and license pinned in `scripts/distribution/node-windows-x64.json`, verifies the Adapter integration bundle against `apps/desktop/shared/adapter-assets.lock.json`, and runs `scripts/distribution/verify-package.mjs` before publishing.
- Adapter update public keys are embedded during packaging through `ROVEWIRE_UPDATE_PUBLIC_KEYS` (configured from `apps/desktop/shared/update-public-keys/adapter-index-public.pem`). Private signing keys never enter this repository.
- Desktop releases use tag `v<release_version>` and title `<release_version>` (bare six-part version, no prefix). Release assets are attached flat to the release page: `Rovewire-<release_version>-windows-amd64.zip` (manifest `os: "windows"`, `arch: "amd64"`), `release-manifest.json`, `SHA256SUMS.txt`, and `CHANGELOG.md` / `CHANGELOG.zh-CN.md`. Releases are created as drafts, downloaded back to verify SHA-256 digests, and published only after verification passes.
