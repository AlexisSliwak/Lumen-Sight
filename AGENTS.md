# LumenSight

LumenSight is a local-first, multi-property camera and lighting system. Preserve
reliable offline lighting, explicit operator control, and honest device state.

Start with [README.md](README.md) and the relevant sections of
[docs/architecture.md](docs/architecture.md). Native code lives in `src/` and
`include/lumen/`; physical integrations in `edge/`; coordination in `server/`;
desktop UI in `desktop/`, spatial editing in the native editor, private services in `cli/`, and the phone client in `mobile/`. The command harness is source-only.

## Product invariants

- Keep `lumen_core`, `lumen_world`, and `lumen_reconstruction` deterministic.
  Accept explicit observations and adapter-supplied monotonic time. Wall-clock
  reads, sleeps, networking, cameras, and device APIs belong in adapters.
  Keep OpenCV, OpenVDB, Embree, gRPC, and Home Assistant out of the portable core.
- Filter input before camera fusion. Mirror ghosts must never enter confidence
  election. Carving affects only `dynamic=true` obstacles and remains frame-local.
  Visibility arriving at an off deadline cancels the off transition.
- Cloud outages must not stop local lighting. Raw fixed-camera video stays local
  by default; cloud inference requires Owner opt-in per camera and encrypted,
  memory-only handling. Keep credentials out of logs, argv, and `.lumenworld` files.
- Authorize every property request against its explicit `home_id`. Preserve
  single-writer ownership, revision checks, and idempotency across retries.
  Keep `world_revision`, `config_revision`, and `event_sequence` distinct.
- Cameras and reconstruction never create lights or light zones. `shadow` mode
  never actuates hardware. Keep desired and reported light state separate;
  missing observations must not become fabricated detections or success.
- New managed homes start with an empty world, never demo fixtures. Require
  explicit Home Assistant fixture selection and confirmed assignments before
  automation. Preserve activation gates and manual overrides. A zone is an
  activation volume; a fixture is a physical light. Auto demand is the OR of
  its mapped active zones; they are not interchangeable.
- Keep the running version separate from the selected release channel. Require
  separate opt-ins for automatic checks, background downloads and reporting.
  Ask once at launch outside Settings about checks. Preserve unanswered
  consent through unrelated edits. After opt-in, check at launch and daily
  while in use and show available releases outside Settings unless muted.
  Verify the release, OS, CPU, data compatibility and digest again at install.
  Keep postponed updates available without granting consent. Require explicit
  approval and a clean workspace for restart. Keep the same shortcut across
  channels and retain a verified recovery path until startup succeeds.
  Defer to stores for store builds. Only publisher-signed direct Android builds
  may request installation. Test switches, rollback and removal on disposable systems.
- Keep a confirmed action separate from a failed follow-up read. Reuse a
  pending request ID only for the same account, scope and intent. Distinguish
  sign-in sessions from local phone grants. Clear rejected access without
  discarding drafts or treating a transport outage as revocation.
- Reset preferences without clearing sessions, pairings, saved passes or worlds.
  Muting alerts must leave device state and failures visible. Recover edits as
  unsaved local copies and never publish a recovery file automatically.
- Exclude credentials and invitation codes from exports. Bind account deletion
  to fresh proof and the reviewed impact. Recheck ownership and controller
  release in the same transaction that removes access.

## Change discipline

- For every change, establish the intended outcome and root cause where relevant.
  Trace execution/data paths, callers, dependencies, contracts, and invariants,
  including affected tests, schemas, configuration, build/CI/deployment, docs,
  and project AI instructions or skills. Review the final diff against that
  analysis; before committing, inspect the staged diff and exclude unrelated work.
- Read affected implementations, consumers, and tests beyond the diff. Check for
  conflicting behavior/configuration, regressions, broken invariants, unnecessary
  complexity, duplicate work, and resource inefficiencies. Verify suspected
  problems with tests or targeted measurements. Fix issues introduced by the
  change; report unrelated findings separately.
- Make the smallest complete fix, including all affected guidance and consumers.
  Preserve unrelated behavior and work. Broad refactors, redesigns, dependency
  migrations, and opportunistic cleanup require an explicit request.

## Engineering defaults

- Understand the existing code and tests, then make the smallest coherent change.
  Prefer clear data flow and concrete functions. Add abstractions or dependencies
  only for a demonstrated need; remove obsolete code within the task's scope.
- In TypeScript, infer local values and annotate exported function contracts
  where useful. Use discriminated unions for meaningful states and `unknown`
  with runtime validation at external boundaries. Do not silence errors with
  `any`, assertions, or non-null assertions; isolate and explain unavoidable
  exceptions. Keep type machinery readable.
- In React Native, use strict TypeScript, function components and hooks, Hermes,
  and the New Architecture. Define native APIs with Codegen TurboModule specs;
  keep capture and secure storage native. Respect safe areas, accessibility,
  app backgrounding, effect cleanup, and bounded cross-thread work. Never weaken
  HTTPS, device-only secrets, or frame acknowledgement checks for portability.
- In C++, use RAII and explicit ownership. Keep decisions separate from I/O.
  Preserve strict compiler settings across languages.
- Change shared contracts at their source in `shared/`, `protocol/`, and native
  headers; regenerate affected bindings. Trace changes through the edge, server,
  desktop services, editor, and mobile, including recovery and reversal paths.
- Protect frame latency and bounded memory: avoid unbounded queues, unnecessary
  polling, repeated serialization, and per-frame work without a measured need.
- Use Context7 for current library, framework, SDK, API, CLI, and cloud-service
  documentation: resolve the library ID first, then query the relevant concept.
  Prefer official documentation if Context7 cannot cover it.

## Verification

Run shell commands with Bash. Use WSL for Linux checks on Windows and the Windows CI runner for platform-specific verification.
Use Node 24 as in CI and the pnpm version pinned in the manifests. The root, `desktop/`, `edge/`,
`cloud-worker/`, `guide-site/`, and `mobile/` install separately; follow
[the local runbook](docs/running-locally.md).

| Change | Required checks |
| --- | --- |
| Native/core | `bash scripts/verify.sh` from the root runs the full verification gate |
| Electron desktop | Build root services first, then `pnpm --dir desktop run typecheck` and `pnpm --dir desktop test` with a graphical session |
| Desktop services, server, shared TypeScript | `pnpm run typecheck` and `pnpm test` from the root |
| Edge or cloud worker | `pnpm run typecheck` and `pnpm test` in each affected package |
| Operator guide | In `guide-site/`, run `pnpm test` and `pnpm run test:scenarios` with `LUMEN_NATIVE_ROOT` set to the native build directory and `LUMEN_CONFIGURATION` to the built configuration |
| Mobile | Build root services, then run `pnpm run typecheck`, `pnpm run lint`, `pnpm test` and `pnpm run test:account` in `mobile/`. For native changes run `pnpm run build:android`, `pnpm run test:android` and unsigned `pnpm run build:ios` on macOS for iOS. |
| Installers and launcher icons | Follow the [unsigned verification procedure](docs/releases.md#verify-installers-without-publishing) on disposable systems. Check the installed artifacts, upgrade failure, recovery and removal. |

- Start with focused checks, then run the applicable gates above. Treat
  `scenarios/*.sim` as executable requirements: add or update a scenario for
  every core behavior change and focused regression tests for other behavior.
- Add extensive automated coverage for changed behavior: normal paths, boundaries,
  failures, and affected integrations, including deadlines, invalid input,
  disconnects, restarts, and retries. Include bug regression tests and demonstrate
  they catch the original defect when feasible. Assert observable outcomes,
  not implementation details.
- Run new tests, relevant existing suites, and all project-required checks on the
  final changes before committing. Preserve the gates in
  [.github/workflows/](.github/workflows/), including audits, rollout E2E,
  native renderer/sanitizer coverage, and mobile platform checks.
  Never weaken valid assertions, skip failures, or bypass checks for a pass.
  If required checks fail or cannot run, report the blocker and do not commit
  or claim successful validation.
- Report what changed, checks actually run, and any failures or skipped checks.

## Documentation and working habits

- For every change, check README/docs, the operator guide, comments, examples,
  contributor guidance, root/nested AI instructions, and project skills with
  their scripts/references. Update affected artifacts in the same change when
  behavior, interfaces, setup, commands, architecture, or workflows change.
  Correct stale links and conflicting examples at their authoritative source.
  Completion requires implementation and guidance to agree; leave unaffected
  artifacts alone. Explain non-obvious constraints concisely and replace stale
  guidance rather than appending history. Include fresh-clone configuration and
  local/Docker/Railway implications where relevant.
- Keep `guide-site/` in this repository; never initialize a nested Git repository.
- Preserve unrelated work. Do not add speculative compatibility layers.
  Keep temporary plans and research outside tracked files.

## PR communication

- When authorized to open a PR or post, use a short outcome-based title following
  repository conventions or Conventional Commits by default. Start the body
  with the problem, then the fix and resulting behavior; include only material
  implementation details, risks, and actual validation. Keep one concern per PR
  and rewrite stale descriptions when scope changes.
- End agent-written PR bodies with the actual model and harness. Begin comments
  and review replies on the user's behalf with brief model/harness attribution.
  Use known identities; if unavailable, honestly identify the agent and use
  "the user". Never guess versions or leave placeholders in posted messages.
- Verify feedback against current source and diff. Explain the specific fix
  with evidence or why it is declined, distinguishing false positives from
  valid improvements outside scope. Resolve threads only after addressing the
  concern or recording a justified dismissal; avoid repetitive status replies.
- Include before/after images for UI changes and a short video when timing or
  motion matters. Use the supported PR upload mechanism, keep PR-only media
  out of source control, and disclose unavailable evidence.
- These writing rules do not authorize opening PRs or posting messages.

## Local codebase audits

Use `$audit-codebase` for a requested repository audit or triage of saved audit
findings. Its workflow is in
[.agents/skills/audit-codebase/SKILL.md](.agents/skills/audit-codebase/SKILL.md).
Reports are local Markdown files indexed by [.audits/INDEX.md](.audits/INDEX.md)
in the git-ignored `.audits/` directory. The skill uses subagents and honors
existing repair authorization. Audit-only requests present prioritized issues
for the user to choose before follow-up fixes.
