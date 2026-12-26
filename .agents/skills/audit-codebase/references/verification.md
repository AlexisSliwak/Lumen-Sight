# Verification routes and execution constraints

Read before running checks. These commands were identified from the repository;
their presence here is not evidence that a future audit ran them. Refresh
package scripts, CMake registrations, CI, versions and applicable AGENTS.md.
Record exact invocations, directories, prerequisites, exit status, counts/skips
and artifact links in the run's `validation.md`.

## Baseline and storage checks

From the resolved repository root, use:

~~~text
git rev-parse --show-toplevel
git branch --show-current
git rev-parse HEAD
git status --short
git ls-files
git ls-files --others --exclude-standard
rg --files --hidden
git diff --check
~~~

Filter generated/vendor/build/runtime output before treating the inventory as
first-party review scope. Do not dump env files, secure stores or runtime secrets.
Use the [reporting contract](reporting.md) for actual ignore/link verification.

## Focused and required gates

| Area and working directory | Check | Authority / prerequisites / meaning |
| --- | --- | --- |
| Native/core, repository root | `bash scripts/verify.sh` | AGENTS.md and `scripts/verify.sh` define the full gate. Includes frozen installs, CTest, Electron, TypeScript, guide, Compose, PostgreSQL when Docker is present and mobile/Android checks. Use `--accept-downloads` for authorized unattended toolchain setup. Run the macOS gate on macOS. |
| Existing native build, repository root | `ctest --test-dir build/managed/debug -C Debug --output-on-failure` | Verify actual configured path first; `CMakeLists.txt` registers tests. Build the appropriate targets before trusting binaries. Use CTest selection for a focused reproduction, then the required full gate. |
| Native sanitizer, supported CI-like host | Configure/build/CTest from the `sanitized` job in `.github/workflows/ci.yml` | Current flags include `LUMEN_BUILD_GRAPHICAL_EDITOR=OFF` and `LUMEN_ENABLE_SANITIZERS=ON`. Copy the current job into an isolated build path; retain the platform/toolchain limitation. Do not reuse another configuration's cache. |
| Electron, `desktop/` | `pnpm run typecheck` and `pnpm test` | Restore root and desktop independently. Build the root first. A graphical session and a working Chromium sandbox are required. |
| Desktop services/server/shared | `pnpm run typecheck`; `pnpm test` | Root package.json; typecheck also covers `e2e/rollout/tsconfig.json`; test builds JS and copies SQL assets before Node tests. |
| Edge, working directory `edge/` | `pnpm run typecheck`; `pnpm test` | edge/package.json; builds `dist` then runs Node tests. Include actual oracle/socket/store regressions when affected. |
| Worker, `cloud-worker/` | `pnpm run typecheck`; `pnpm test` | cloud-worker/package.json; admission, crypto and inference tests. |
| Guide, `guide-site/` | `pnpm test` and `pnpm run test:scenarios` | Build static artifacts and run the guide examples against the real simulator. Set `LUMEN_NATIVE_ROOT` to the absolute build directory and `LUMEN_CONFIGURATION` to the built configuration. Check changed interactions in the generated guide. |
| React Native, `mobile/` | `pnpm run typecheck`; `pnpm run lint`; `pnpm test` and `pnpm run test:account` | Run the scoped suite first. Build root services before the account integration check against the disposable coordinator. See `mobile/package.json` and `.github/workflows/ci.yml`. |
| Android, `mobile/` | `pnpm run build:android` | Mobile CI and the full gate require the Android SDK and JDK 17. Use `bash scripts/ci/test-android-release.sh` from a disposable Linux checkout root for ephemeral signing, bundled assets and ABI checks. Test the publisher identity separately when authorized. |
| Android JVM, `mobile/` | `pnpm run test:android` | Bash and the Gradle wrapper, JDK 17 and the Linux Android SDK for Linux checks. |
| iOS, `mobile/` on macOS | `pnpm run build:ios` | Requires Xcode and CocoaPods. For launcher changes, run `bash ../scripts/ci/test-ios-launcher.sh` after this build. It creates and removes a temporary simulator. Inspect the installed icon and distinguish simulator and physical device evidence. |
| Runtime restart/offline parity, repository root | `pnpm run test:e2e:rollout` | Root package.json and `e2e/rollout/orchestrate.mjs`; Docker engine and image dependencies required. See isolation rules below. |
| Dependency advisories, each of root/desktop/edge/worker/guide/mobile | `pnpm audit --json` | Package lockfiles and CI audit jobs; network/advisory availability required. Inspect package/reachable usage before severity claims; unavailable advisory service is a check gap. |
| Release artifacts | Current installed smoke checks in `.github/workflows/release-installers.yml` | Run the installed workspace diagnostics and renderer smoke tests. Check the desktop menu entry, private services, shared modules and guide. Build, signature/notarization, installation and publication are separate results/actions. |

Root, desktop, edge, worker, guide and mobile install separately. Use versions pinned by manifests,
lockfiles, CI and activation scripts; do not opportunistically upgrade while
auditing. Preserve generated output ownership when running parallel commands.

For focused Node checks, run the owning package's build, discover its emitted
test path, then invoke `node --test` on that file. Avoid guessed stale paths
or interpreting an empty test-name selection as success. Record actual selected
test count. For core behavior, inspect relevant `scenarios/*.sim` and the
real scenario runner; a mock of the core does not verify core behavior.

## Real fixtures and optional checks

- RTMO: inspect `models/manifest.json`,
  `edge/tests/inference.test.ts` and `.github/workflows/edge-images.yml`.
  Supply an existing verified artifact through `LUMEN_RTMO_GOLDEN_MODEL_PATH`
  when available. Otherwise report the golden test as skipped and distinguish
  a verified mock/preprocessing check from actual model inference.
- PostgreSQL: `server/tests/migration-integration.test.ts` uses
  `LUMEN_AUDIT_TEST_DATABASE_URL`. Point it only to a dedicated disposable
  database; verify concurrent migrations, rollback and retry. The test owns a
  random schema, not permission to operate on a production database.
- HA/cameras/phones: use supplied protocol fixtures and actual local sockets/
  subprocesses where helpful. Record missing physical integrations and exact
  behaviors still requiring hardware. Do not actuate a real property just to
  obtain audit evidence without that scope being authorized.
- Graphics: inspect CI's supported renderer smoke and adapter matrix. State the
  actual backend/device/build mode; portable fallback does not exercise Vulkan.
  Shaders, GPU waits and presentation often need different evidence from CPU tests.
  Both smoke backends check transparent triangle coverage. The Linux Vulkan
  job additionally runs fresh smoke processes with `LUMEN_VULKAN_SMOKE_FAILURE`
  set to `reset-pool`, `reset-fence`, `record-end`, `submit`, `present`, and
  `present-suboptimal` to exercise failed-frame retirement and queue draining.
  These injected failures do not verify physical GPU-disconnect behavior.
- Performance: use the method in `investigation.md`; there is no blanket
  benchmark command that validates every latency, memory and scaling concern.

## Isolation and result integrity

Read orchestration before running it. Use a distinct rollout-only
`COMPOSE_PROJECT_NAME` for each concurrent run. Rollout uses
`e2e/rollout/.runtime/project-<name>/` and removes that project's Compose
volumes and runtime data. Inspect the chosen project's existing data and
preserve any debug stack before reusing its name. Older state directly under
`.runtime/` is outside the project-specific cleanup path.
Keep test-service names/ports/data separate from operator stacks.

Builds and tests may rewrite generated files, create caches or fetch packages.
Coordinate shared native/React Native/JS build directories. Source-only probes use
isolated fixtures and minimal test doubles; track all created processes/files.
Run a wait only long enough to observe progress, with explicit timeouts where
needed. Never hide a hung test by killing it and reporting pass.

Save command failures and retry outcomes separately. Distinguish product failure,
infrastructure failure, skipped/unsupported check and identified-only command.
Do not cache this document's commands or a previous run's test counts as current
proof. After a repair, rerun affected checks and mandatory gates; repeat broader
checks only for changed code, failures or unresolved interaction concerns.
