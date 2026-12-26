---
name: audit-codebase
description: "Thoroughly audit LumenSight for bugs, measurable inefficiencies, security and recovery failures, and misleading guidance. Use for whole-project or scoped audits, audit follow-ups, and authorized remediation with subagents and evidence-backed fix groups. Do not use for creating skills, routine feature edits, or a narrow diff review."
---

# LumenSight codebase audit

Investigate the actual working tree systematically. Suspicious code is a lead
to resolve, not a finding to manufacture. Coverage and evidence determine
completion; passing tests or a quiet reviewer do not prove the absence of bugs.

## Read the right detail

- Always read [project-context.md](references/project-context.md) for the flow
  map and project-specific traps. Refresh its anchors against current source.
- Before investigation, read [investigation.md](references/investigation.md)
  for boundary, failure, performance, logging and configuration methods.
- Before running checks, read [verification.md](references/verification.md)
  for commands, prerequisites and destructive side effects.
- Before creating reports, read [reporting.md](references/reporting.md).
  Use [report-template.md](assets/report-template.md) for the canonical register.

This package is self-contained. It needs no personal/global skill or prior
audit report. Read current [AGENTS.md](../../../AGENTS.md),
[README.md](../../../README.md), and relevant
[architecture](../../../docs/architecture.md) sections as the contract.
Resolve disagreements between policy, docs, tests and implementation; do not
silently redefine the requirement to match existing behavior.

## Boundaries and critical promises

Default to all first-party code, configuration, delivery tooling and current
guidance unless the user narrows scope. A narrow audit still follows the
selected behavior's consequential dependencies; record that expansion.

Preserve these source-backed priorities:

- Portable core/world/reconstruction decisions use explicit observations and
  adapter-supplied monotonic time; device, network and clock I/O stay in adapters.
- Reject input before fusion; mirror ghosts never win; dynamic carving stays
  frame-local; visibility at an off deadline cancels off.
- Local lighting survives cloud loss. Shadow mode does not actuate hardware.
  Desired, pending, reported, unknown and unavailable state remain distinct.
- Every property operation enforces explicit home scope. Lease ownership,
  world/config revisions, event sequence and idempotency are different contracts.
- Managed homes start with an empty world. Explicit, attested HA fixture
  selection and confirmed reciprocal zone assignments precede automation;
  both server and edge derive activation readiness from the authored world.
  Edge rejection must recover to shadow without leaving physical retries active.
- Authored work, encrypted pending frames and secret boundaries survive failure,
  undo, switching, retries and restart. Cameras never create lights or zones.
- Protect bounded memory and frame latency. Prefer small comprehensible fixes;
  a larger abstraction or dependency needs a demonstrated benefit.

The user's existing repair authorization persists. Audit-only runs write reports
and necessary ignore rules, not application fixes. When fixes are authorized,
record each verified finding before implementing it and continue without asking
for the same selection again. Skill authoring is not an instruction to run an audit.

## 1. Establish scope, baseline and safe evidence storage

1. Resolve the real repository root, including moved checkouts/worktrees. Read
   applicable parent/root/nested instructions. Record UTC, checkout, branch,
   HEAD, requested baseline, dirty/untracked source and authorization.
2. Inventory tracked and relevant untracked/hidden first-party paths with Git
   and `rg --files --hidden`. Exclude generated/vendor/build/runtime data from
   source review with explicit reasons; inspect owning schemas, generators,
   manifests and boundary validation instead. Include unlisted new subsystems.
3. Preserve the existing working tree and previous reports. Do not reset,
   clean, stash, regenerate over, or silently format unrelated work.
4. Use a unique UTC run under `.audits/`. Follow the reporting reference's
   ignore checks before creating artifacts; never overwrite or untrack an
   existing report. Update `.audits/INDEX.md` with an in-progress entry.
5. Create `ISSUES.md`, `coverage.md` and `validation.md`. Start a file
   disposition ledger and a flow/contract/consumer matrix. Every in-scope file
   must be assigned, inspected, or explicitly unresolved; filenames alone are
   not inspection. Record source exclusion separately from unavailable testing.

**Gate:** baseline, authorization, storage checks and a complete ownership map
exist before reviewers begin.

For saved-finding triage, read the selected run first and map its issue IDs to
the current source. Scope the new run to those findings and affected flows;
link the original cards and preserve their evidence. A resolved old defect is
a revalidation result, not a new finding. Do not expand triage into a whole-project
audit unless requested.

## 2. Delegate and preserve independent coverage

For a whole-project audit, assign at least two independent reviewers and up to
three concurrent lanes when capacity permits. This workflow explicitly calls
for bounded subagents. Schedule further waves for the remaining areas; the
coordinator works on cross-component flows and validation. A focused, tightly
coupled scope may run locally with that reason recorded.

If delegation is unavailable, investigate sequentially and record the missing
independent review. Missing tools or hardware create specific coverage gaps;
they do not justify inventing reviewer results or omitting source inspection.

Use current available subagent tools and inherited settings. Assign concrete
paths, flows and verification duties from the project context, not generic
roles such as "find bugs." Keep graphics/shaders, delivery, configuration and
guidance visible; they must not disappear behind the three main runtime lanes.

Each assignment receives:

- Resolved root/run paths, baseline, owned source, exclusions and relevant rules.
- Required forward/reverse/failure traces, performance questions and test anchors.
- One `agents/<assignment>.md` destination for its summary; no shared-report,
  source, Git or service mutations during discovery and no further delegation.
- A requirement to return inspected symbols/flows, evidence, checks actually
  run, negative results, suspicious candidates and concrete coverage gaps.

Coordinate shared native builds, React Native cleanup, generated bindings, ports,
Docker projects and database fixtures centrally, or use isolated paths.
Save every substantive reviewer result and follow-up, including clean,
partial, failed and contradictory reports. If an agent cannot save its report,
the coordinator saves its returned text. Recover failed assignments where
possible; do not claim independent coverage that did not occur.

**Gate:** every material area has an owner; shared checks have one scheduler.

## 3. Trace behavior and suspicious code to consequences

Apply every relevant area in the project context and the investigation matrix.
Review high-risk entry points and state writers completely; inspect the actual
callers, indirect callbacks and final consumers, not only the suspicious function.

For each critical flow, record:
entry -> validation/auth -> queue/await -> state owner -> commit/actuation ->
acknowledgement/event -> client/operator state -> reverse/recovery path.

Inspect ordinary success, malformed/boundary input, concurrent interleavings,
partial failure, cancel/dispose, restart and retry. Mark an inapplicable case
with a reason. Trace errors/logs and effective configuration alongside the action.
Check current docs, examples, comments, AGENTS.md and project skills against both
implementation and intended policy.

Use searches, compiler diagnostics and existing tests to discover leads.
Record plausible leads in a candidate ledger and resolve them by evidence.
Missing tests, a cast, a long function or personal style preference alone is
not a defect. Do not require an issue quota.

**Gate:** critical flows have explicit outcomes, ownership and observation
paths; unresolved boundaries identify the next concrete probe.

## 4. Examine efficiency with realistic evidence

Follow the investigation reference's measurement procedure. Inspect hot paths,
queue/cache lifetimes, copy/serialization boundaries, repeated scans, database
work, subprocess/model startup and CPU/GPU synchronization.

Estimate scaling from real loops and data ownership, then profile or reproduce
credible costs using controlled workloads. Include tail latency and retained
resources, not only averages. Preserve correctness/quality while comparing
alternatives. Distinguish a measured inefficiency, a demonstrated unbounded
resource path, and a hypothesis awaiting measurement.

Reject speculative micro-optimization and broad rewrites without evidence.
Record useful negative results so the next reviewer does not repeat the same
search. Large worlds, camera silence, slow devices and offline backlogs deserve
explicit coverage even when tiny fixtures pass.

**Gate:** every retained performance concern has workload, cost, consequence
and evidence, or remains outside verified totals.

## 5. Validate, challenge and group findings

1. Re-read every candidate against the current tree and all affected consumers.
   Establish criterion origin, reachable trigger, expected/actual behavior,
   impact and source locations.
2. Confirm with a focused reproduction or complete corroborated static trace.
   Record exact command, working directory, result, environment and limitations.
   An infrastructure failure is not automatically an application bug.
3. Use Context7 for version-dependent library/API/tool claims: inspect the
   version, resolve the library, query one concept, and prefer primary docs
   as fallback. Never submit private source or secrets to documentation tools.
4. Have a different reviewer challenge every P0/P1 finding. Independently
   challenge consequential performance claims and proposed broad remedies too.
   Preserve contrary evidence. Missing independent review stays a limitation.
5. Disposition every candidate: accepted, duplicate, dismissed with reason, or
   needs evidence. Deduplicate by root cause/remedy; retain original reports.
6. Assign stable `AUD-001` IDs and one owning `GRP-001` fix group per accepted
   issue. Use the reporting reference's P0-P3, D1-D4 and complexity points/ranges.
   Include dependencies, verification, rollout and guidance work in estimates.

**Gate:** verified totals contain only evidenced issues; groups have concrete
outcomes, acyclic dependencies and observable acceptance checks.

## 6. Publish the audit or execute authorized repairs

Save the reconciled register, coverage, candidate decisions, all reviewer
summaries and check results before presenting conclusions. Keep the existing
`ISSUES.md` / `.audits/INDEX.md` convention.

For audit-only work, present the report and prioritized groups, then ask which
issues to investigate, fix or defer. A clean audit needs no fix-selection question.
For already-authorized repairs, use that selection and proceed.

During repair, assign non-overlapping source ownership. Revalidate the finding,
make the smallest coherent correction and update affected consumers, tests,
configuration, current documentation and AI guidance. Keep historical reports
intact. Prefer regressions through real interfaces; core behavior changes need
a scenario. Use the required verification gates from current AGENTS.md.

**Gate:** `fixed` requires implementation plus dated acceptance evidence;
an untested patch, plan or disappearing symptom is not closure.

## 7. Re-audit changes and close honestly

After each coherent fix batch:

- Review the diff against the finding and intended behavior; remove unnecessary
  abstraction, duplicated policy and unrelated changes.
- Recheck callers, sibling operations, reverse paths, failure ordering,
  persistence compatibility, configuration and documentation.
- Re-run affected checks and required integration gates. Broaden or repeat only
  for changed source, failures or unresolved concerns; do not blindly rerun suites.
- Feed newly evidenced defects back into the register and repair authorized
  ones. Reconcile stale reviewer conclusions with the final source.

For "keep auditing and fixing," continue until all retained findings are
resolved or explicitly blocked/deferred under the user's scope, critical-flow
and file coverage are accounted for, and final review raises no unresolved
candidate. Do not stop merely because the current tests pass.

Before completion, verify links, IDs, issue/group ownership, estimates,
dependencies, counts, ignored/untracked artifacts and baseline preservation.
Record actual passes, failures, skips and unavailable environments separately.
Unexamined material scope or consequential unresolved assumptions make the
audit partial; disclose exactly what is missing and the next check.

An audit can be complete while its findings remain open in audit-only mode.
Repair completion is a separate status. Never promise that a checklist or finite
audit certainly finds every possible bug. Report verified outcomes and limits.
