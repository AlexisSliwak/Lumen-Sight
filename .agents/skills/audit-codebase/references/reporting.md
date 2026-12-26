# LumenSight audit reporting contract

Preserve the existing `.audits/INDEX.md` and per-run `ISSUES.md` convention.
Do not create a second audit directory, rename old IDs, or rewrite historical
runs. This contract adds recoverable coverage, auditor summaries, candidate
decisions and grouped estimates without depending on earlier reports.

## Storage and output

From the resolved root, inspect `.audits/INDEX.md` and relevant previous runs.
Before writing, check:

~~~text
git check-ignore -v --no-index .audits/INDEX.md
git ls-files -- .audits
~~~

Ensure root `.gitignore` contains `/.audits/`; add only that rule if missing
and permitted by the current task. If an allowed local ignore mechanism is
needed, document it. Never automatically untrack or overwrite existing tracked
reports. Use a fresh unique UTC directory, suffixing a collision rather than
reusing it. Check a real newly written file with `git check-ignore -v --no-index`
and `git ls-files`; a directory rule alone is insufficient evidence.

~~~text
.audits/
  INDEX.md
  UTC-run/
    ISSUES.md
    coverage.md
    validation.md
    agents/
      assignment.md
      assignment-update-001.md
    evidence/
      reproduction files and redacted logs
~~~

The coordinator owns INDEX.md, ISSUES.md, coverage and validation. Reviewers
write only assigned summaries, or return them for the coordinator to save.
Preserve all substantive summaries and challenges, even clean/failed/partial
ones. Use incrementing update files for follow-ups and retain the original
evidence. Canonical issue/group cards may remain inside ISSUES.md; split large
supporting evidence into links, not duplicated conclusions.

Skill source stays available to Git; audit output is ignored separately.
For a non-Git target, agree on a local output location and state that Git ignore
verification is unavailable. Never save credentials or raw private frames in
reports. Use computed relative links to source and verified lines/symbols.

## Coverage and candidate ledger

In coverage.md record each in-scope first-party file's disposition and inspected
symbols/paths, plus critical flow -> contract -> owner -> consumers -> check
relationships. Include logging, effective configuration and current human/agent
guidance. Track planned, inspected, partial and explicitly excluded work without
equating file counts to confidence. Name material unknowns and a next probe.

In validation.md give every reviewer candidate a stable local identity and one
verdict: accepted AUD-ID, duplicate of AUD-ID, dismissed with contrary evidence,
or needs evidence with next check. Keep suspicion and discovery estimates out
of verified counts. Retain competing interpretations until resolved.

Check records include command/static trace, directory, baseline, mode/fixture,
actual result and count/skips, log link, limitation and affected issue. Mark
identified-only checks explicitly. Distinguish source inspection, mocked tests,
actual integration, hardware checks and release verification.

## One set of scores

Retain report-local `AUD-001` IDs and existing P0-P3 / D1-D4 semantics.
Assign `GRP-001` to independently implementable fix groups. IDs never change
when sorting; cross-run references name the run as well as the ID.

| Priority | Meaning |
| --- | --- |
| P0 / 0 | Confirmed critical exposure, ongoing data loss or essential system failure requiring immediate containment. |
| P1 / 1 | Substantial reachable failure in an important workflow or boundary. |
| P2 / 2 | Meaningful bounded correctness, reliability, measurable efficiency or demonstrated maintenance defect. |
| P3 / 3 | Small concrete tooling/guidance/maintenance benefit; taste alone is not a finding. |

Explain trigger, impact, blast radius, frequency when known and workaround.
Severity does not increase merely because the remedy is difficult.

| Difficulty | Meaning |
| --- | --- |
| D1 / 1 | Localized correction with established behavior and narrow verification. |
| D2 / 2 | Related components/edge cases with known design and focused integration. |
| D3 / 3 | Subtle concurrency, compatibility, migration or cross-component state reasoning. |
| D4 / 4 | Architectural/domain uncertainty requiring investigation and staged work. |

Difficulty includes reasoning, validation and rollout complications. Preserve
older reports' stated ratings rather than silently converting their history.

Resolution complexity is a separate size estimate: **1, 2, 3, 5, 8, 13 or 21
points**, with a low-high range using the same scale and containing the estimate.
These are not hours. Anchors: 1 tiny local correction; 2 isolated behavior/check;
3 several edits and regression; 5 cross-module integration; 8 cross-package or
compatibility/setup work; 13 substantial staged work; 21 split before execution.
Include code, tests, configuration, documentation, AI guidance and verification.
For unknown remedies, estimate discovery separately and leave resolution pending.

Record evidence confidence and estimate confidence separately with rationale.
A corroborated static failure can be confirmed without a reproduction; disclose
unrun checks and remaining assumptions rather than inventing failed-before proof.

## Canonical issue card

Every accepted issue includes:

- ID, title, category, status, baseline, source locations, origin auditor links
  and exactly one owning group.
- P/D/complexity/range, evidence confidence, estimate confidence and reasons.
- Criterion authority; reachable trigger; expected versus observed behavior;
  impact; actual reproduction or complete static path; contrary evidence.
- For performance: workload/build/hardware, measured or proven cost, retained
  resource/scaling behavior, correctness parity and missing measurements.
- For logs/config/guidance: mode, setting precedence/final consumer, correlated
  non-secret evidence, exact guidance claim and whether policy is disputed.
- Minimal remedy, affected consumers/contracts, alternatives only where useful,
  dependencies and observable acceptance checks.
- Dated decisions, independent challenge, changes and resolution evidence.

Statuses: open, selected, in-progress, blocked, fixed, deferred, dismissed.
Do not mark fixed before required implementation/checks pass. Explain every
blocked/deferred/dismissed status and whether it leaves repair scope incomplete.
Audit completion and repair completion are independent.

## Fix groups and ordering

Each issue has one owning group; links to related groups do not duplicate work.

Each group records its outcome, members, ordered implementation steps, affected
files/consumers/guidance, dependencies, conflicts in file ownership, acceptance
checks and status. Dependencies must exist and be acyclic.

- Group priority is the smallest member P number.
- Group difficulty starts at the largest member D number; increase only for
  a named integration problem, up to D4.
- Estimate shared work once. Show assumptions and overlap adjustment, then
  choose a scale point and range, for example 3 + 3 - 1 shared fixture = 5 (3-8).
- Do not include predecessor work in a group's estimate. Sum group points only,
  if a total is useful, and label the total a rough size indicator.
- Prefer reviewable groups around 1-8 points; justify 13 and split 21.
  Urgency and dependency readiness determine order, then smaller scope.

## Summary, decisions and final integrity

ISSUES.md is the canonical summary/register. Include scope/baseline,
audit/repair statuses, verified counts by priority, grouped table, first ready
action, coverage, checks, candidate backlog, limitations, auditor links and
decision history. Use the local template; remove empty example findings.
A clean audit has zero accepted issues/groups and still records what was checked.

Honor existing user authorization. Ask for selection only for audit-only work
with findings that have not already been selected. Reports must be reviewable
before a required selection; do not insert another approval stage for already
authorized fixes. A clean result needs no artificial action request.

Before completion verify:
unique IDs; candidate verdict coverage; every issue's reciprocal group ownership;
valid dependencies and no cycles; consistent scores/ranges/counts; all substantive
auditor summaries saved; resolvable report/source links; actual files ignored and
untracked; final working tree compared with baseline; final implementation and
current guidance aligned.

Unexamined material scope, failed reviewer coverage or consequential unverified
assumptions require a partial status with next steps. Unsupported environments
remain explicit verification limits. Never convert "not checked" to "no issue."
