# Investigation methods

Read before reviewing assigned flows. Apply relevant rows to the concrete
project paths in [project-context.md](project-context.md). Record why a check
does not apply instead of generating boilerplate or silently skipping it.

## Coverage is evidence, not a checkbox

Maintain two linked views in `coverage.md`:

1. **Files/symbols:** baseline path, classification, owner, inspected entry
   points/state writers, depth, evidence and unresolved portions.
2. **Flows:** product promise, entry point, indirect consumers, state owner,
   configuration, observation path, verification route and remaining gaps.

Allowed file dispositions: assigned, inspected, partial, generated/vendor
excluded, runtime/binary excluded, or out of scope with reason. A directory
summary may group files only when every member and the actual inspection depth
remain recoverable. Generated bindings need producer/schema/consumer parity
checks even when generated text is excluded from manual review.

Every critical flow needs normal behavior and applicable adverse paths below.
A test covering one helper does not cover all routes, variants or asynchronous
consumers. Reconcile inventory again before closure to catch newly added files.
Prior reports are leads; verify the current implementation and changed assumptions.

## Trace each suspicious lead

1. Name the suspected invariant, authority and consequence.
2. Find callers, producers, validators, state readers/writers and reverse actions.
   Follow wrappers, events, promises, timers, subprocess pipes and native bridges.
3. Draw a small timeline or state table showing state before, each await/commit,
   competing work, acknowledgement and recovery. Identify the linearization point
   where success becomes authoritative.
4. Establish reachable preconditions. Include actual mode, role, configuration,
   platform, input size and lifetime; remove impossible branches from the claim.
5. Look for contrary evidence: an earlier validator, later generation fence,
   outer transaction, existing bound, invariant in a caller, or test fixture
   that makes the proposed trigger unrealistic.
6. Reproduce through the smallest meaningful interface, or record a complete
   static trace with assumptions. Keep the original failure evidence.
7. Resolve the candidate and link its verdict. New uncertainty creates a named
   next probe; neither a grep match nor inability to reproduce proves a defect.

Useful search leads include unchecked external casts; catch-and-continue;
fire-and-forget calls; timer/subscription creation; state captured before await;
revision-only caches; repeated full scans/serialization; raw key-only replay;
manual resource release; unchecked length arithmetic; stale TODO/FIXME notes.
Search only relevant first-party scope with `rg`, then inspect implementations.
No pattern is automatically prohibited or automatically a finding.

## Boundary and failure matrix

| Dimension | Questions to instantiate for the owned flow |
| --- | --- |
| Identity and authority | Wrong/missing/revoked account, role, home, edge, device, session, endpoint or key? Authorization before cached replay and side effects? Cloud/local and admin/mobile routes truly distinct? |
| Input shape and numbers | Empty, one item, duplicate, max-1/max/max+1, negative, zero, NaN/infinity, overflow, truncation, malformed encoding, unknown enums, missing/extra fields, byte/character mismatch? Validate before allocation or mutation? |
| Geometry and representation | Units, axes, handedness, image crop/stride/rotation, axial depth/range, matrix layout, precision, quantization and degenerate vectors agree across producers/consumers? |
| Time | Equal, just-before and just-after deadlines; silence; late/reordered timestamps; clock rollback/jump; mixed wall/monotonic units; expiry across restart; counter precision/wrap? |
| Replay and history | Identical versus changed-key content; different operation/home/revision; concurrent versus completed retry; legacy receipts; undo/redo/new branch; old snapshot/ACK after a new commit? |
| Concurrency | A starts, B supersedes, A succeeds or fails; stop/release/logout during work; two writers or subscribers; reentrancy; mutation between validation and use; response before durable state? |
| Failure boundaries | Before and after each file/DB/secret/queue/network commit; native rejection; process exit; lost ACK; partial response; one dependency failing after another initializes; timeout while completion races? |
| Lifetime and recovery | Start twice, stop twice, cancel during startup, dispose while idle/busy, reconnect repeatedly, restart with backlog, clean shutdown versus interruption; every owned resource released? |
| Output and observability | Correct response/error/status, event sequence, command receipt, desired/reported/pending display, stale indicators and redacted diagnostics? Can a failure be correlated without exposing data? |

Select high-consequence combinations, not a blind Cartesian product. In
particular, combine valid-looking data with wrong authority, delayed completion
with newer state, and persistence success with failed acknowledgement.
For a changed boundary, test its inverse operation and at least one sibling
consumer when relevant.

## Persistence, parsing and ownership

- Trace durable identity and schema through creation, reads, migration, deletion,
  restart and retries. Check unique keys include their intended scope and
  distinguish receipt identity from current-state validity.
- Determine which writes are transactional together and which are only ordered.
  Inspect rollback and cleanup after each gap; do not infer distributed
  atomicity from a database transaction or rename.
- Test semantic validation as well as byte/hash integrity. Include archive path
  containment, hard links/symlinks, row/count arithmetic, expansion budgets,
  partial protocol frames and schema-version consumers.
- Name owners of snapshots, models, GPU buffers, decoders, socket subscriptions,
  timers, processes, request bodies, temporary files, keys and retained journals.
  Trace replacement/teardown. Cancellation must reach the owned work, not merely
  stop awaiting its result.
- Distinguish a snapshot from a mutable shared object, and logical revision from
  immutable content identity. Examine caches and callbacks after history branching.
- Keep failure probes in disposable fixtures. Before deletion/moving, verify
  resolved targets stay within the intended fixture. On Windows use one shell
  and literal paths; never turn enumerated paths into another shell's commands.

## Efficiency investigation

Do not optimize by appearance. Start with a credible cost on a supported path.

### Establish a reproducible workload

Record hardware/OS, versions, build mode, dataset/model digest, settings,
concurrency, input scale, duration, warm-up and sample count. Keep outputs,
quality thresholds and correctness assertions equivalent. Separate cold start,
steady state, idle, overload and recovery. Use non-secret fixtures.

Choose scales from actual limits and likely operation: camera count/rate,
tracks/zones/portals, occupied voxels/mesh batches, image/depth dimensions,
capture chunk backlog, retained events/receipts, household/home/light counts,
snapshot size and reconnect bursts. Compare multiple sizes (for example
1x/2x/4x within safe limits), not only a tiny happy-path sample.

### Follow the cost across boundaries

| Surface | Costs and comparisons |
| --- | --- |
| Camera -> core -> HA | Decode/inference/fusion queue wait, dropped/stale frames, per-stage latency, physical ACK blocking, fairness and idle advancement; one stalled camera/core/device versus healthy peers |
| Native world/editor | Full-world copies, history retention, mesh rebuilds, repeated ray/voxel scans, cache invalidation, allocations; unchanged world versus edits/undo/resize |
| CPU/GPU | Upload frequency/bytes, resource recreation, synchronization stalls, fences and in-flight work; CPU timing is not GPU execution or presentation timing |
| Mobile capture | Native/JS copying, encryption/hash buffers, raw admission, journal rewrite/flush, upload batching, slow disk/edge and cancel latency; restart backlog versus active capture |
| Control plane/store | Serialized repository contention, full-state cloning/serialization, scans and database queries, response/event sizes, duplicate fan-out, rate-limiter storage and multi-replica contention |
| Edge/cloud inference | Model/session initialization, tensor conversion, decoding, concurrency permits, body buffering, repeated inference, cancelled work and cleanup |
| UI, packaging, tools | Repeated subscriptions/scene creation, polling while idle, guide assets, dependency/image/package size, update downloads and startup/process leaks |

Measure elapsed time and distribution (median and p95/p99/max with adequate
samples), CPU, allocations/retained memory, bytes copied/read/written,
queue/cache size, request/query count and subprocess/GPU resources as applicable.
Measure wait time separately from work time. Observe resources after returning
to idle and across repeated cycles to distinguish a cache plateau from a leak.

The current 5 fps/200 ms camera cadence is a scheduling input, not an invented
universal end-to-end SLA. Derive bounds from current code/product requirements;
when no performance budget exists, report measured cost and workload sensitivity.

### Decide whether the concern is verified

- Show baseline, observed growth/cost and consequence. A proven unbounded queue
  with a reachable stalled consumer can establish a defect without waiting for OOM.
- Give complete loop/data-flow reasoning for complexity claims. Confirm data
  distributions, maximum sizes and frequency; big-O alone does not prove user impact.
- Use multiple observations or controlled repeats where noise matters. Avoid
  Debug-versus-Release, warm-versus-cold or different-quality comparisons.
- Demonstrate which bound, latency, resource or maintenance cost a proposed
  remedy improves and what it costs in correctness, memory, quality or clarity.
- Require observable parity for optimizations. A faster result caused by omitted
  validation, lost frames or missing work is not an improvement unless that loss
  is an explicit, visible overload policy.
- Keep unmeasured plausible concerns in the investigation backlog. Do not create
  tests that assert the implementation's line-by-line structure.

Conciseness review asks whether policy is duplicated, a caller must know
unnecessary internals, unused paths/dependencies persist, or one fix requires
synchronized edits across avoidably coupled modules. Cite an actual change cost
or inconsistent behavior. Prefer eliminating work/state over adding a general
framework; preserve abstractions that demonstrably contain complexity.

## Logging and effective configuration

Trace a representative success and failure from origin to sink/operator state,
including wrappers, event listeners, log levels, redaction, buffering/sampling
if present, retry and shutdown. Verify request/home/command/capture/frame/sequence
identity survives async boundaries. Detect missing listeners, swallowed rejection,
double reporting, success before commit and misleading stale telemetry.
Use correlated state plus logs; absence of a log and cross-process timestamps
alone do not prove ordering. Assess diagnostic volume and secret-containing
error strings as well as structured fields.

For each consequential setting, follow defaults -> file/env/CLI/build injection
-> parsing -> overrides/restoration -> final consumer. Record effective
non-secret values, scope and reload/restart behavior. Exercise unset, empty,
false, malformed, conflicting and boundary values when meaningful. Compare
local/test/CI/container/deployed modes only where supported; inspect the actual
launcher and mount/environment precedence. A declared option is not proof it
takes effect, and a test-only override is not proof of production behavior.

## Guidance and intended policy

For every consequential claim, link current guidance and its source/test/config
authority. Verify interfaces, examples, shell syntax, working directory,
dependencies, defaults, supported platforms, button labels and failure/recovery
instructions. Include scoped AGENTS.md and this skill's resources.

Classify discrepancies as stale guidance, implementation violating an established
requirement, or unresolved intent. Respect historical material and do not fix
policy merely by copying current code into the docs. In audit-only mode report
the discrepancy; authorized fixes update affected code, tests, configuration and
current human/agent guidance together.

## Evidence quality

Preserve both confirming and contrary evidence, exact commands/results and
fixture identities. Distinguish static reasoning, mocked behavior, real
subprocess/socket/database tests, physical-device validation and release checks.
A substitute validates only the boundary it actually exercises.

Record performance and behavioral non-findings with inspected scope and evidence.
Every candidate gets a verdict and next step; uncertainty must remain visible.
No auditor's clean summary overrides another unresolved reachable failure.
