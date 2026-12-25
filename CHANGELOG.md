# Changelog

## 0.9.0

- Cleared temporary visibility through dynamic obstacles when the world
  changes without new camera observations.
- Kept late socket events and heartbeat replies from interrupting a new
  edge connection. Concurrent desktop requests share one token renewal.
- Required a protected signing key for Android releases. Added the camera
  adapter tests and signing checks to mobile CI.

- Reorganized the operator guide into four setup paths with per-step links,
  local progress, chapter search and a filterable shortcut reference. The
  illustrated overview links to the editor tour. Locally bundled Three.js
  scenes load on demand and include a keyboard-accessible fallback.
- Rebuilt the native workspace around a cutaway demo home, a viewport toolbar,
  searchable objects, selectable labels and an inspector that follows the
  selection. Added a 16-second sample walk, keyframe snapping and frame steps.
  Restored cooldowns on backward seeks and clipped Vulkan grid lines before
  upload. Fixed a crash when hiding the selected object. Existing dock
  layouts remain available.
- Retired the standalone `lumen` command, package launchers and terminal
  dashboard. Use **Home controls** in LumenSight Editor for enrollment,
  property management, device setup, live status, issue filtering, occupancy,
  diagnostics and JSON exports. Integrations can use the home-scoped API.
- Fixed the Windows installer template and made channel changes replace
  the private runtime even when the selected build bundles an older version.
- Added recent layouts, global object search, window and panel restoration,
  separate crash recovery copies and a dirty-state fix for edits after undo.
  Recovery keeps the last saved world intact.
- Redesigned mobile sign-in, home switching, live status and device controls.
  Paired actual and desired light states, added responsive tablet layouts and
  kept the recording indicator visible across tabs. Activation and occupancy
  actions require a fresh review if the underlying data changes.
- Added in-app preferences, running release notes, independent update alerts,
  optional automatic checks, manual checks and feedback links. The desktop
  can stage verified installers with separate permission. Mobile uses
  confirmed store links. The browser offers a self-contained offline guide.
  Stable and Nightly selections remain pending until the new build opens.
- Added personal data export, active session review and remote sign-out on
  desktop and phone. Account deletion checks identity, ownership and the
  exact property impact. Owners can invite another Owner from the editor.
- Added a ten-step property guide with portable progress and safe, separate
  preparation and launch steps. Guide users can undo a progress replacement.
  Phone users can pause uploads and review an interrupted mapping pass
  before finishing it or discarding the local frames.
- Replaced npm with pinned pnpm 11 workflows, frozen pnpm lockfiles, pnpm-aware
  Docker builds, installer packaging, development scripts, CI caches, and an
  explicit native-build-script dependency allowlist.
- Added a Node 24/Fastify multi-home control plane with Argon2id password
  storage, mandatory Owner TOTP, rotating refresh tokens, single-use recovery
  codes and invitations, Owner/Manager/Viewer authorization, idempotency,
  optimistic revisions, audit events, edge leases, and sequence-resumable live
  state.
- Added PostgreSQL persistence, Redis rate limiting/event fan-out, private
  S3-compatible content-addressed snapshots, SQL migrations, health/readiness
  endpoints, a production Dockerfile, Railway configuration, and local Compose
  with PostgreSQL, Redis, and MinIO.
- Added the Linux x64/ARM64 property edge with ONVIF Profile T discovery and
  Profile S fallback, manual RTSP, FFmpeg decoding, pinned RTMO-s ONNX Runtime
  inference, Home Assistant WebSocket/REST integration, encrypted local
  secrets, SQLite recovery/outbox, atomic world caching, and a deterministic
  native core oracle.
- Added explicit camera binding and phone-assisted fiducial calibration with
  reprojection diagnostics, calibrated world projection, 5 fps sampling,
  200 ms fusion epochs, late-frame rejection, anonymous temporal association,
  and no face recognition.
- Added deterministic blind-section occupancy after input rejection and camera
  fusion: independent multi-person tokens, duplicate-camera collapse, directed
  portal crossing, indoor uncertainty persistence, adjacent-portal
  transfer/removal, underflow protection, immediate property exits, bounded
  outdoor expiry, restart checkpoints, and exact-off-deadline cancellation.
- Added a property-local Home Assistant candidate list and edge-signed,
  short-lived explicit fixture selection. Home creation rejects initial
  fixtures, fabricated candidates, camera-created lights, and import-all
  flows. Fixtures expose separate desired/reported state,
  connectivity, observation time, activation reason, zone OR demand, and
  Auto/Forced On/Forced Off/external override behavior.
- Added Owner configuration of Home Assistant through the bound local edge.
  The edge validates credentials before encrypted replacement, reconnects
  with bounded backoff after transport loss and stops retrying a rejected
  credential until replaced. The control plane never receives it.
- Made bounded outdoor-property behavior opt-in per fixture so backyard
  occupancy can drive only explicitly eligible outside lights.
- Added explicit Owner review before activation, a return to Shadow and
  per-camera consent for encrypted cloud inference. Creating a property and
  generating its one-time edge code are separate actions. Owners can pair
  phones and revoke capture access independently of account sessions.
- Added two-sided edge replacement fencing: the old edge persists an inactive
  lease and signs a release attestation before the control plane revokes its
  credential, closes its socket, and permits a new pairing.
- Added a 20-second idle-edge heartbeat for the 60-second cloud lease and
  rejected expired leases on every edge-scoped world, runtime, discovery,
  command-result, and inference path while preserving explicit renewal.
- Replaced lifecycle readiness flags and arbitrary zone strings with
  checksummed schema-v3 activation and bidirectional fixture/LightZone
  validation. Edge activation rejection now advances a safety revision and
  forces a complete shadow sync.
- Made managed-world ownership explicit end to end. Every new home receives a
  deterministic empty schema-v3 revision-zero bundle with no sample cameras,
  people, zones, or fixtures; direct user cloud writes return
  `active_edge_required`; and the native editor reads and saves through its
  protected per-home edge binding. The edge validates and activates each
  optimistic revision, persists an offline-outbox archive, and alone commits
  it through the edge-scoped cloud endpoint.
- Removed the implicit edge-Compose world seed. Managed edges synchronize and
  cache the control-plane snapshot; `LUMEN_WORLD_PATH` is now only an explicit
  standalone/development seed paired with `LUMEN_EDGE_HOME_ID`.
- Added Android/iOS Flutter clients for account/TOTP login, household home
  selection, camera/light/occupancy state, overrides, outside classification,
  reconciliation, Ed25519 local-edge pairing, and real guided mapping through
  CameraX, ARKit scene depth, and AVFoundation fallbacks.
- Added an encrypted durable mobile frame journal with unique capture/frame
  identity, strict sequence, chunk hashes, exact acknowledgements, bounded
  backpressure, restart recovery, explicit finish/cancel, and direct local-edge
  upload.
- Added the optional, exact-size/SHA-pinned Depth Anything V2 Small ONNX
  adapter for RGB-only AR mapping. Raw relative inverse depth becomes metric
  only after real pose/intrinsics, translated multi-view, photometric
  consistency, and deterministic scale-quality gates; failed gates remain
  explicitly pending.
- Added managed editor arguments, platform-secure credential loading,
  reconnecting home event state, immutable track/frustum/section/light
  overlays, optimistic edits, and offline read-only behavior.
- Added the managed-schema inspector for authoring and editing property
  boundaries, sections, portals, camera definitions, light fixtures, and light
  zones from an empty home. Two-sided light mappings and relationship-aware
  deletes are atomic and undoable, and editor open now imports v1/v2 layouts
  into a collision-safe v3 sibling while preserving the original.
- Upgraded managed projects to checksummed schema v3 with property boundaries,
  indoor/outdoor sections, directed portals, authored cameras, light zones,
  explicit fixtures, and copy-preserving schema-v1/v2 import.
- Added protocol-v2 generated Protobuf home/revision/event/capture records,
  authenticated binary WebSockets, strict message/home/sequence validation,
  and 12-minute sequence-resumable rotation. Protected reconstruction patches
  now reject camera, topology, zone, fixture, binding, and policy edits
  atomically.
- Added secure live-client token refresh plus full runtime resynchronization on
  sequence/revision gaps, and 30-day capture-only mobile edge sessions with
  local-administrator inventory and immediate revocation routes.
- Added per-camera Owner-opt-in cloud inference using ephemeral X25519 and
  AES-GCM, active-edge authorization, bandwidth limits, memory-only decryption,
  model-hash verification, normalized input enforcement, concurrency/rate
  limits, transient buffer zeroization, and degraded rather than fabricated
  observations.
- Corrected both local and cloud RTMO preprocessing to the reviewed SDK's
  planar BGR 0–255 contract, enforced its 0.05 detection threshold, and added
  a project-owned fictional-person golden that runs against the exact
  hash-pinned model in release CI.
- Added blind-indoor, outdoor-property, and protected-reconstruction scenarios;
  native/service/edge/worker/mobile tests; multi-architecture edge image smoke
  builds; SBOM generation; vulnerability scanning; and current architecture,
  protocol, deployment, mobile, README, changelog, and operator-guide
  documentation.
- Added a one-command Docker rollout test with real PostgreSQL, Redis, Silo,
  and control-plane containers. It verifies two-home isolation, signed fixture
  selection, camera calibration, portal and occupancy lighting state, desktop and
  protobuf client parity, control-plane interruption, encrypted edge outbox
  recovery, exact sequence resumption, and opt-in cloud-inference degradation.

## 0.8.0

- Added a persistent green guide-running indicator with the active loopback
  address and a conditional **Stop Guide** dashboard action.
- Made Windows native-editor launches self-contained in development as well as
  installed packages by copying the matching MinGW runtimes beside the editor.
  Startup errors now identify Windows loader failures such as an incompatible
  runtime DLL instead of reporting only an unsigned decimal exit code. Native
  verification now smoke-tests the editor with an empty `PATH`.
- Replaced the C++ project console with a TypeScript/ESM production CLI built
  with Commander 15, React 19.2, and Ink 7. The installed application provides
  `status`, `doctor`, `update`, `editor`, and `guide` commands plus a compact
  TTY dashboard; redirected use produces plain text or JSON.
- Removed installed build/test orchestration and the legacy `--status`,
  `--doctor`, `--build`, and `--verify` options. Production packages contain a
  private Node 24 LTS runtime, native tools and libraries, the prebuilt guide,
  models/resources, and examples—not CMake, vcpkg, compilers, source, or tests.
- Replaced **Build & Update** with a production **Update** action. Current
  installations show a disabled grey
  `Already at the latest version · v0.8.0`; a newer compatible release adds a
  banner and enables `Update to vX.Y.Z`.
- Added immediate and 60-second update polling with overlap prevention,
  unchanged-state suppression, cleanup on unmount, and polling suspension while
  staging or installing.
- Added the schema-versioned local release-feed emulator. It selects only the
  highest newer stable version for the current OS and architecture and rejects
  malformed/oversized manifests, traversal, symlinks, missing files, and
  size/SHA-256 mismatches.
- Added locked cache staging, confirmation, and platform-native installer
  handoff for MSI, PKG, DEB, and RPM packages. The CLI restores the terminal and
  exits after successful handoff rather than replacing or relaunching itself.
- Added x64 and ARM64 packaging metadata for Windows, macOS, and Linux plus a
  developer command that publishes artifacts before atomically replacing the
  local feed manifest. Emulator packages remain explicitly unsigned until a
  signed public release channel exists.
- Kept guide/editor process ownership, polling, filesystem access, installer
  lifecycle, and all wall-clock behavior in the TypeScript adapter layer.
  Scenario 11 now makes that boundary an executable product requirement.
- Reframed activation, bootstrap, demo, and verification scripts as source-only
  developer helpers. Complete verification now covers native/CTest scenarios,
  CLI typecheck/tests/build, and the static guide.
- Updated the README, architecture, changelog, and packaged operator guide for
  the self-hosted production installation and update flow.

## 0.7.0

- Added one-command managed activation on Windows, macOS, and Linux. The new
  project CLI checks for stale build work, guides foundational tool setup,
  owns a pinned repository-local vcpkg checkout, configures the full
  SDL3/ImGui/Vulkan editor, and exposes status, build, verify, and doctor modes
  without requiring manual dependency or toolchain configuration.
- Cut initial activation work by using shallow pinned vcpkg checkouts,
  preserving configured binary feeds, restoring from both machine-wide and
  repository caches, and avoiding duplicate Debug/Release dependency builds
  under MinGW. The unused second console compilation was removed. Activation
  now builds runnable targets only; selected compiled checks are prepared
  together on demand, while verification still builds the complete test
  target. Successful configuration is stamped separately and package lookup
  caches are refreshed, preventing a failed or migrated configure from being
  treated as current.
- Embedded the four reviewed Vulkan 1.1 SPIR-V modules with an external-file
  override, removing glslang from ordinary project dependencies and eliminating
  roughly two minutes of shader-toolchain compilation from a clean MinGW setup.
- Reworked the interactive console into a project command center with
  persistent build/configuration/guide status, direct editor and verification
  actions, and an explicit Build & Update workflow.
- Made the local operator guide a managed background session. After startup the
  CLI returns to its command center with the URL and running indicator visible;
  operators can reopen, refresh, or stop it, and CLI shutdown guarantees
  cleanup.
- Replaced the Win32/GDI/Direct3D 11 graphical shell with one SDL3 and Dear
  ImGui editor for Windows, Linux, and macOS. Vulkan 1.1 is loaded through volk,
  GPU memory is managed by VMA, macOS can run through an installed MoltenVK
  runtime, and an SDL/software raster path keeps the editor available when
  Vulkan cannot present.
- Added per-user Graphics Options for Auto/Vulkan/Portable backend selection,
  explicit GPU UUID, presentation mode, frame cap, one to three frames in
  flight, 50–200% render scale, Off/2x/4x/8x MSAA, UI scale, FPS placement,
  Performance/Balanced/Quality presets, Apply/Revert, and live renderer
  telemetry. Versioned preferences are written atomically outside projects.
- Added `--graphics-info` and
  `--smoke-test --renderer=portable|vulkan` diagnostics, manifest-mode vcpkg
  dependencies, cross-platform graphical-editor builds, and scenario 12 for
  deterministic graphics-capability normalization without world mutation.
- Stopped the open-guide CLI from clearing and repainting its entire ready
  screen on every server-monitor heartbeat. Startup remains animated, while
  the ready state redraws only for reopen, shutdown, or another visible state
  transition.
- Precomputed opened-entity Euler coefficients once per bounds or evaluated-mesh
  operation, replacing repeated trigonometric calls for every box corner and
  every rendered mesh vertex while preserving the X/Y/Z transform order.
- Cached person-path duration and loop metadata by immutable world revision, so
  fixed-step editor playback scans scene entities once after a revision change
  instead of up to three times per 120 Hz transport step.
- Reject reconstruction patches whose confidence is NaN, infinite, negative,
  or greater than one instead of allowing non-finite evidence to bypass the
  minimum-confidence gate.
- Accelerated synthetic image and spatial processing. Camera Euler
  coefficients are calculated once per rendered frame, immutable spatial
  queries precompile occupied voxel IDs/bounds and active entity bounds, frame
  sources move queued metadata, the simulated worker retains only its bounded
  evidence summary, and the mobile spool reports pending counts in constant
  time with correct zero-sized batches.
- Reused native-editor GDI pens, brushes, and fonts by visual style instead of
  creating and deleting Windows kernel objects for every grid line, mesh edge,
  marker, button, and text label on every repaint.
- Reduced per-frame person-fusion and visibility overhead without changing
  election or lighting semantics. Valid observations are referenced instead of
  copied, union-find paths are compressed, distance comparisons avoid
  unnecessary square roots, gaze thresholds are precomputed, and the ordered
  zone-volume samples now use fixed stack storage.
- Optimized curved editor primitive construction while preserving serialized
  topology order. Sphere, cylinder, and cone meshes now index previously seen
  edges in constant time, reserve their exact topology, and reuse circle
  samples instead of repeatedly scanning edges and recalculating angles.
- Fixed severe native-editor frame drops when objects fill the viewport. The
  software renderer now reuses its render targets, stores compact inverse depth
  and ownership, caches camera projection, culls off-frustum and closed
  back-facing geometry, and rasterizes only covered scanline spans with
  incremental edge and depth values.
- Added the no-argument `lumen` console dashboard for non-technical operators.
  It provides guided quick, scenario, selected, and complete test runs; clear
  progress and result summaries; cancellation, rerun, and troubleshooting
  reports; prerequisite guidance; and direct access to the best available
  editor. A complete run covers all 18 CTest cases, the static guide, and the
  Flutter app.
- Added guided prerequisite installation to the console. Missing Node.js/pnpm
  and Flutter screens now list relevant package managers with installed status,
  can set up supported missing managers, show exact commands and sources, and
  require separate confirmation before installing a dependency.
- Refreshed every interactive console selection with a high-contrast focused
  card, persistent non-color focus marker, visible shortcuts, contextual
  explanations, and consistent controls. Added monochrome and line-oriented
  accessibility modes through standard environment settings.
- Improved dependency installs with conditional Windows UAC elevation, visible
  download progress, truthful elevated-process cancellation, accepted reboot
  success codes, and immediate failure explanations sourced from the current
  installer attempt and Chocolatey log. Elevated execution accepts only a
  protected machine-scoped Chocolatey executable; WinGet owns its installer
  UAC instead of being pre-elevated from `PATH`.
- Added same-process environment refresh after dependency and package-manager
  installs. The console reloads Windows machine and user `PATH` values while
  preserving paths inherited by the current process, rescans known manager
  locations, and continues the pending check without restarting the console.
- Reworked the interactive console around explicit `RUNNING`,
  `WAITING FOR YOU`, `DONE`, `NEEDS ATTENTION`, and `CANCELLED` states. Every
  captured check now shows an animated heartbeat, elapsed time, overall step,
  latest safe output line, and cancellation guidance. Mobile package
  preparation, guide tests, Flutter tests, installers, browser handoffs,
  editor sessions, invalid selections, reports, and error paths all use the
  same persistent state vocabulary and clear next actions.
- Added **Open Guide** to the no-argument dashboard. It prepares the latest
  static walkthrough, starts a loopback-only managed preview, opens the default
  browser, keeps a copyable address and simple reopen/close controls visible,
  automatically avoids occupied ports, and leaves no server running after the
  operator returns.
- Added programmable, entity-owned paths for detected people. Timed waypoints
  interpolate both world position and normalized gaze while keeping authored
  routes relative to each person's base anchor.
- Added deterministic global timeline transport with play, pause, resume, seek,
  reset, fixed-step advance, looping, and 0.25x, 0.5x, 1x, 2x, and 4x rates.
  Playback never reads wall time and does not create world revisions.
- Added the native `8 / PATH` viewport workflow, waypoint and gaze handles, and
  a bottom transport bar for scrubbing and exact keyframe navigation.
- Upgraded project persistence to schema v2 with checksummed `paths.lvp`
  storage while retaining read compatibility with schema-v1 projects.
- Added portable editor commands and scenario DSL events/assertions for path
  authoring, transport state, playhead, sampled person position, and gaze.
- Routed animated poses through the existing camera filtering, fusion,
  visibility, mirror rejection, dynamic carving, and light hysteresis pipeline.
  No network protocol or physical-adapter wire contract changed.

## 0.6.0

- Added opaque, depth-ordered entity faces so solid objects no longer reveal
  geometry behind them. Hidden objects remain translucent viewport references,
  are excluded from picking, and appear both at their original hierarchy path
  and in a path-labeled Hidden Objects section with a Show All action.
- Added a Blender-style Knife tool (`K` or `7`). A dragged screen line inserts
  vertices at every crossed edge and updates adjacent edges and faces in one
  undoable transaction.
- Replaced detected-person ellipsoids with editable multi-part mannequins and
  limited gold sight lines to directly visible person-to-zone connections.
- Removed center-point entity culling, keeping partially visible meshes stable
  across camera positions and rotations.
- Preserved horizontal camera FOV across aspect-ratio changes; widening the
  viewport now reduces vertical coverage without stretching the scene.
- Reconciled held movement keys against native key state so menu and toolbar
  interactions cannot leave camera motion latched after release.
- Expanded Object Explorer disclosure hit targets to the complete collection
  row and added familiar `G`, `R`, `F`, `H`, `Alt+H`, and `K` workflows.

## 0.5.0

- Replaced the abstract starter scene with a rectangular editable home:
  floor, ceiling, four wall assemblies, a teal hinged door, camera, detected
  person, and live task-light zone.
- Added a native File/Edit/View/Object/Help menu with atomic layout save/open,
  default-home reset, dirty-close protection, undo/redo, and viewport actions.
- Added a Blender-inspired Object Explorer with hidden objects pinned first,
  per-object viewport visibility, nested collections, collapse state, grouping,
  rename, scrolling, and contextual right-click actions.
- Added an Options tab with optional framerate telemetry and four selectable
  display corners, plus live detected-person and visible-zone diagnostics.
- Added sphere, cylinder, and cone primitives and a detected-person component.
- Added X/Y/Z snap constraints with one-, two-, or three-axis operation and
  camera flight throughout the FROM/TO workflow.
- Unified middle-mouse look and simultaneous movement in the 120 Hz input step
  to remove mixed-input camera jitter.
- Connected editor people, cameras, dynamic doors, mirrors, structure, and
  light zones to the deterministic visibility engine. Visible zones glow gold;
  hidden zones remain dark.
- Replaced center-only zone tests with bounded volume sampling so any genuinely
  visible part of a zone can activate it without weakening occlusion rules.

## 0.4.0

- Added Blender-inspired selection sets: LMB toggles the current mode target,
  while Ctrl+LMB adds or removes its deduplicated implied vertices.
- Added color- and label-coded X/Y/Z gizmos with MOVE, ROTATE, and SCALE
  sidebar modes, plus fine Shift-drag control at 0.1 sensitivity.
- Added deterministic vertex snapping that freezes the selected vertices,
  accepts arbitrary FROM and TO vertices, and applies `TO - FROM` as one
  undoable translation.
- Added cancel-first RMB behavior, a `Shift+F10` keyboard equivalent, and a
  contextual action menu and key legend. Delete now appears only for a
  deletable Object selection and Extrude only for a selected Face.
- Expanded the deterministic editor scenario to 94 assertions, including
  cross-entity transforms, locked-selection rejection, current-space snapping
  of articulated doors, cancellation, and legacy topology compatibility.

## 0.3.0

- Rebuilt native-editor picking around cursor camera rays, including reliable
  locked-surface inspection, explicit select-through cycling, zone-outline
  picking, and exact voxel targeting.
- Replaced point-like Add behavior with drag-sized Box, Wall, and Slab
  primitives backed by persistent editable mesh topology.
- Added object, vertex, edge, and face selection; horizontal and vertical
  handle movement; face extrusion; transactional delete; and undo/redo.
- Added a clear component palette for hinged and sliding doors, windows,
  mirrors, furniture, and cameras, with authored motion for both door types.
- Added drag-created zone meshes that can be stretched by vertex, edge, or
  face and extended with topology-producing face extrusion.
- Made Erase operate only on exact ray-hit voxels, aligned the in-app key
  legend with each active tool, made whole-object deletion explicit, protected
  locked geometry, and made the inspector responsive on wide and high-DPI
  displays.
- Made history/tool commands cancel unfinished previews safely, reconciled stale
  selection after undo/redo, and added whole-face picking and highlighting.
- Expanded the static guide with complete editor workflows and added
  persistence, topology validation, paint, erase, extrusion, and deletion
  regression coverage.
- Added a 49-assertion headless editor scenario covering sized meshes, zone
  extrusion, exact voxel edits, locks, delete, undo, and redo.

## 0.2.5

- Replaced depth-only grid clipping with deterministic clipping against all six
  camera-frustum planes before integer screen projection.
- Anchored camera-following grid windows to overlapping 16 m world chunks so
  movement no longer recreates line segments every meter.
- Added boundary tolerances and full-frustum line/polygon regression tests.

## 0.2.4

- Corrected vertical middle-mouse camera rotation to follow the drag direction.
- Replaced timer-driven movement with a fixed 120 Hz input simulation and
  compositor-synchronized presentation.
- Stabilized camera-following grid endpoints on world coordinates to remove
  sliding and line churn while moving.
- Added near/far polygon clipping and a translucent contact treatment for
  surfaces intersecting the camera.

## 0.2.3

- Replaced discrete Windows key-repeat movement with a 60 Hz held-key input
  loop supporting simultaneous, normalized camera-relative movement.
- Added camera-near/far clipping for grid segments so crossing lines are
  clipped instead of disappearing wholesale.
- Added camera-following XY, XZ, and YZ grid planes with colored world axes.

## 0.2.2

- Replaced the fixed isometric demo projection with a camera-relative
  perspective viewport, so camera movement and FOV edits visibly affect the
  scene.
- Added middle-mouse view rotation, active-tool cursor previews, highlighted
  tool selection, viewport picking, voxel/material editing, component and zone
  placement, and interactive door toggling.
- Added camera-basis and camera-relative movement regression coverage.

## 0.2.1

- Statically link the GCC, C++, and threading runtimes in MinGW executables by
  default. This prevents Git for Windows or another MinGW installation from
  supplying incompatible runtime DLLs at process startup.
- Added verification that MinGW test executables have no dynamic MinGW runtime
  dependency.

## 0.2.0

- Added continuous sparse world coordinates with 5/2.5/1.25 cm precision.
- Added zero-thickness polygonal surfaces and parameterized spatial entities.
- Added immutable world snapshots, transactions, undo/redo, atomic project
  persistence, schema metadata, and checksums.
- Added versioned protocol types and a Protobuf reconstruction service contract.
- Added reconstruction patch evidence policy, clutter filtering, synthetic
  RGB/depth rendering, and a simulated worker.
- Added native Windows and portable creative editor applications.
- Added mobile capture guidance, resumable spool, revisioned preview cache,
  Flutter UI, native C ABI, and mobile CI.
- Added idempotent/shadow output mocks and a local mock Home Assistant server.
- Extended scenario events with reconstruction patches and undo.
- Added continuous-space and patch-policy executable scenarios.
- Replaced the guide server scaffold with a backend-free static walkthrough.
- Added cross-platform CI, sanitizer CI, Git hygiene, and one-command
  verification.
