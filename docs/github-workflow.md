# GitHub CI & Branch Workflow

> Core principle: **Let CI own the merge gates; humans focus on judgment.**

## 1. Repository & Branch Policy (`main`)

| Setting | Value |
|---|---|
| Default branch | `main` |
| Merge method | **Squash merge only** (Merge commit and Rebase disabled) |
| Branch cleanup | Automatically delete head branches after merge |
| History | Linear history required |
| Direct push | Blocked (admin bypass applies **only for pull requests**) |
| Required approvals | `0` (single-maintainer mode; CI green is the gate) |
| Up-to-date branch | Required before merge (`strict_required_status_checks_policy: true`) |
| Force push / deletion | Blocked |

Ruleset and repository settings are codified in [scripts/apply-ruleset.sh](../scripts/apply-ruleset.sh) and can be re-applied idempotently via `gh api`:

```bash
bash scripts/apply-ruleset.sh
```

## 2. CI Checks (Required on `main`)

Defined in [.github/workflows/ci.yml](../.github/workflows/ci.yml):

| Check context | What it verifies |
|---|---|
| `lint` | `npm run lint` + `npm run build` (`tsc -b && vite build`) |
| `test-rust` | `cargo test --manifest-path src-tauri/Cargo.toml` |
| `build · windows-x64` | `npm run tauri build -- --no-bundle` on `windows-latest` |
| `build · macos-arm64` | `npm run tauri build -- --no-bundle --target aarch64-apple-darwin` on `macos-latest` |
| `build · linux-x64` | `npm run tauri build -- --no-bundle` on `ubuntu-22.04` |

Platform labels in the build matrix are fixed so required status check names never silently drift.

## 3. Branch & PR Conventions

- Branch prefixes: `feat/`, `fix/`, `refactor/`, `docs/`, `chore/`, `release/`.
- Keep PRs focused (soft target < 400 lines diff; split structural refactors by single responsibility).
- Fill out [.github/PULL_REQUEST_TEMPLATE.md](../.github/PULL_REQUEST_TEMPLATE.md) (motivation, scope, verification commands, risk/rollback).
- Agent code reviews should be posted back as a PR comment (`gh pr comment <n> --body-file review.md`) for traceability.

## 4. Release Workflow (Decoupled from Merge)

- `main` stays releasable at all times, but merging a PR does **not** publish a release.
- Releases are triggered manually by pushing a version tag (`vX.Y.Z` or `vX.Y.Z-prerelease`) or via `workflow_dispatch` on [.github/workflows/release.yml](../.github/workflows/release.yml).

## 5. Security & Dependencies

- [.github/dependabot.yml](../.github/dependabot.yml) groups weekly updates for `npm`, `cargo`, and `github-actions`.
- Dependabot vulnerability alerts, automated security updates, secret scanning, and push protection are enabled.

## 6. Emergency Bypass

- Only repository admins can bypass checks, and **only on a Pull Request** (never direct push to `main`).
- After any emergency bypass merge, leave a PR comment explaining the reason and follow up with tests.
- Rollbacks use `git revert` via a normal PR.
