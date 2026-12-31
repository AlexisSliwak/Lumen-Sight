# Changelog

## 0.9.0

### LumenSight Studio

- Find exact IDs across large properties, pin live readings and filter zone
  activity and fixture history. Open the relevant camera or occupancy section
  from Overview. Create a property directly in a reviewed household.
- Edit individual calibration coordinates, undo marker changes and revert
  single zone assignments. Compare how moving, changing eye height or
  adjusting a counter affects a sightline in Light study.
- Pin a service check, compare later results and review recent update
  attempts. Open troubleshooting from an offline checklist and return to
  the same instruction.

- Trace a zone to its lights and a light to its zones from Overview. Review
  changes across filtered assignments and keep links with missing readings.
- Add another Home Assistant light from the fixture receipt. Reposition a
  calibration marker on a local still without retyping its measurements.
- Open an already added light directly from the picker. Review the selection
  again after a controller change. A stale confirmation can no longer
  replace another operator's newer light mode.
- Compare an on-time and late return to view in Light study. Inspect new
  requests alongside the final desk light state.
- Find objects by linked IDs, isolate a selection or preview up to 32 spaced
  copies of a shape. Undo the copies together.
- Compare settings with defaults, restore individual choices and work
  through service checks without losing your place. Save exact setup steps
  and download runnable examples in the offline guide.
- Use the new Electron workspace to set up a property, study an example
  sightline without an account and open the model editor. Search for views,
  properties, fixtures, zones, cameras and occupancy sections with Ctrl+K or ⌘K.
- Press Ctrl+F or ⌘F to filter lists. Find manual and external overrides,
  review hidden zone selections, and open a camera or light from a failed
  readiness check. Session history identifies which lights changed.
- Drag the observer in Light study, pin a comparison and undo experiments.
  Frame a selection or a collection in the editor, return to the previous
  view and step between keyframes. Bookmark an exact topic in the guide.
- Find settings by keyboard. Switch between service checks while they run,
  filter services that need attention and review recent operations.
- Choose Live status to filter problem readings and save a private snapshot.
  Sign in through your own browser or recover a damaged local login. Ending
  a session also closes its open views on the coordinator.
- Try a sample walk in the editor’s local demo. Use Cutaway to select objects
  behind walls without changing how lighting responds. Follow the offline
  guide’s examples and return to your saved setup steps.
- Inspect the eye position, ray, obstruction and activation volume in plan
  or elevation. Select a fixture to compare automatic demand, operator override
  and the last state reported by Home Assistant.
- Manage the private Docker Compose stack or connect an existing Railway
  environment. The Linux controller stays at the property and keeps lighting
  working during coordinator outages.
- The private stack now uses Silo for object storage. Before upgrading an
  existing MinIO volume, follow the [backup steps](docs/deployment.md).
- Pair controllers with a specific property. Review readiness and requested
  versus applied modes before activating. Use the protected local pause if
  the coordinator is unreachable.
- Studio and the phone ask once at launch about automatic GitHub checks.
  Opt in to see available Stable or Nightly releases from the main screen
  at launch and during use. Manual checks and alerts remain independent.
  Read release notes in the app. Studio and the standalone editor can
  download updates with separate permission. Choose **Later** to keep the
  verified package or **Update and Restart** to switch at the same shortcut.
  Both check startup and attempt recovery if the new version fails.
  Both channels include installers, the offline guide and phone source.
  Publisher-signed direct Android builds can download and verify an update
  in the app, then ask Android to confirm installation.
- Export, import and reset preferences without removing personal data.
  Studio, Light study and the model editor restore window placement.
- Review sessions, sign out another device, export personal data and review
  account deletion on desktop and phone. Owners can invite a successor
  without leaving a shared property or paired controller unattended.
- Restart an interrupted authenticator enrollment. After verification, replace
  an authenticator using the current password, an existing factor or spare
  recovery code and proof from the new authenticator. Review the result
  after a connection drop.
- Find surfaces, fixtures, cameras, zones and sections in the model editor.
  Use Save As to keep a separate local copy. A stale window can no longer
  overwrite a changed project. Undo restores object visibility and collections.
- Review a light override before sending it. A successful request stays
  visible even if refreshing the property fails. Retrying an uncertain count
  correction or invitation reuses its original request.
- Match a phone by its device fingerprint and revoke local controller access
  separately from signing it out. Keep encrypted passes when forgetting a pairing.
- Concurrent Studio and model editor session writes now retry temporary
  Windows file sharing conflicts without repeating an account change.
- Large layouts share unchanged geometry across undo and redo. Saving,
  checkpointing and publishing reuse the last encoding of an unchanged map.
  Recover an interrupted draft with this editor before opening it in an older version.
- Publish a managed layout in the background. Later edits stay in your draft.
  Review the writer's active layout after an unconfirmed save. Each window
  uses its own verified project copy.
- Repeated clicks on a voxel face now select the same cell as the first
  click, including on Linux ARM64.
- Vulkan reuses unchanged scenes and uploads compact voxel data. Live zone
  labels and changing overlays take less work on large maps.
- Studio and phone clients space out reconnection attempts during outages.
  Manual upload retries remain available while map frames are queued.

### Lighting and mapping

- Select a waypoint by its label, edit time, position and gaze together,
  insert a pose at the playhead and frame a route in the native editor.
  Review filtered zone assignments in the property workspace.

- Check a camera's last reported issue and suggested next step. Review a
  corrected count for an eligible blind section and refresh to check the
  controller's report. A changed controller invalidates a pending review.
- Check the reviewed world before activation and the reported count before
  a correction. Removing a zone or section retires its readings without
  changing fixture assignments. Missing eye-height evidence stays unconfirmed.
- Use less memory when reconstructing a room or opening a large map. The
  phone can upload a verified mapping frame without encoding it twice.
- Send light commands faster on properties with long histories. When a
  controller reconnects, only its property needs to check for pending work.
  A replaced controller can no longer interrupt the new connection.
- Give each camera batch its full collection window and reduce idle
  database writes when cameras are unavailable.
- Calibrate in the camera's normalized image space using surveyed floor
  and elevated points. Reachable tests estimated eye-to-volume visibility.
  In view also requires a measured viewing direction. Use Shadow to verify
  sightlines in the actual room before enabling automation.
- Wait for the controller to apply the camera catalog before binding a private
  stream. Keep existing calibrations when adding another camera.
  Reduce decoder buffering so a 5 fps feed can start before the
  controller marks it offline. Sample each actual camera frame at most once.
  Limit RTMO threads on the controller and the optional inference worker to
  keep frame processing responsive.
- Keep usable observations when a camera fails. A healthy peer can still
  prove visibility. Incomplete coverage cannot confirm an empty scene or
  extend the uncertainty hold indefinitely.
- Use the longest applicable delay among people who can see each zone.
  Check the bend of each leg so standing people with long torsos no longer
  trigger the seated delay or the wider seated viewing angle.
- Reject mirror ghosts before fusion, preserve authored apertures and limit
  dynamic obstacle carving to the current frame. Index obstacles to reduce
  repeated intersection work in large scenes.
- Create managed properties with an empty world. Confirm physical fixtures
  explicitly and link each to one or more activation zones. A fixture stays
  requested while any of its eligible zones demands light.
- Track portal crossings for blind sections and require opt-in for outdoor
  occupancy. Restore occupancy across restarts and keep overrides intact
  through reconnects, delayed reports and controller replacement.
- Import legacy layouts into a separate checksummed project. Review mapping
  passes before applying them and recover earlier models as new revisions.

### Services and mobile

- Pin readings in the terminal or on the phone. Return to unsent count
  corrections, prepare surveyed positions, filter saved passes and inspect
  reconstruction previews from three directions on the phone.
- Switch between authenticator and recovery code entry during browser
  approval. Edge and worker health failures now give a short diagnostic
  without displaying credentials or service response bodies.

- Inspect zone activity and linked fixtures from the phone. Resume one
  saved mapping pass from its acknowledged frames.
- Find other sign-ins by client or date. Check active grants per device
  fingerprint in Studio and see when a one-time pairing code expires.
- Check device approval codes before sending. Search and open readings
  in the terminal dashboard and review individual light overrides.
- Search the phone's property and device lists. Inspect each assigned zone,
  adjust occupancy drafts and check activation requirements from Home.
  Find interrupted passes by property, coordinator or pass ID.
- Approve a sign-in in a narrow browser window and check the original app
  after an uncertain response. The terminal dashboard can filter issues
  and overrides and rechecks reviewed actions before sending.
- Use the React Native companion for sign-in, device pairing, guided mapping
  and property controls. Encrypted capture journals preserve separate passes
  across interruptions and resume from acknowledged progress.
- Restore Android release bundling with pnpm and check the signed test APK
  for 16 KiB page compatibility on ARM64 and x86-64 in CI.
- Keep fixed-camera video local by default. An Owner can allow encrypted,
  memory-only inference per camera. The workspace shows when fallback is
  actually processing frames. Stopping the worker lets active model calls
  finish and clear frame buffers before the process exits.
- Scope persistence to the changed property, bound reconnect payloads and
  recover missed events without overwriting newer configuration or models.
  The rollout suite exercises two properties, a coordinator interruption
  and recovery through PostgreSQL, Redis and object storage.
- Ship only the target CPU inference binding and leave package managers in
  the build stage. Verify the native binding as each image is assembled.

### Upgrading and distribution

- Stop all coordinators, back up PostgreSQL and follow the database upgrade
  instructions. Older writers cannot use the migrated database. Property
  controllers can continue running locally.
- Install the Electron archive for the complete workspace or a separate
  native editor package. Nightlies use their own profile, window title and
  icon. Check the release checksums and commit before use.
- Build and verify with Bash, Node 24 and pinned pnpm dependencies. CI covers
  Linux, Windows, macOS, Android and unsigned iOS builds. The operator guide
  ships with the app and includes a hardware-free walkthrough.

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
