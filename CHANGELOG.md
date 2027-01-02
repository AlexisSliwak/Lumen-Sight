# Changelog

## 0.9.1

### Updating Studio

If you run Studio 0.9.0 or 0.9.1, skip Update and Restart. It can roll back
a working update. Save your work and close Studio and the editor.
Download the matching Desktop installer from LumenSight on GitHub Releases,
verify it against SHA256SUMS and run it. For portable Studio, verify and
extract the archive into a fresh folder. Keep the old copy until you check
the new version in Application and confirm your projects open.

### Windows update

The model editor no longer opens extra terminal windows while loading,
saving or monitoring a managed property. This fix applies to both the
editor included with Studio and the standalone editor.

- If you use 0.9.0 on Windows, preserve your edits and close the model
  editor. Update before reopening a managed property.
- If you also installed the standalone editor, update it separately using
  Workspace → Settings → Check now or the Editor only download.
- This patch keeps the 0.9.0 saved-data formats. Updating Studio leaves
  the property controller running.

### Editing and recovery

- The editor loads and saves managed layouts without starting an external
  HTTP client or writing an extra upload file.
- A cloud outage no longer triggers a sign-in refresh. An expired session
  can still renew once and retry the read.
- If the controller cannot confirm a save, the editor keeps the layout
  open for review. Check the active layout before trying again.
- Forcing software rendering now works even when the preferred graphics
  driver is unavailable. The graphics report identifies the active driver.

### Controllers and updates

- Controller pairing, connections and status reports use the installed
  controller version.
- Local coordinator readiness checks use less CPU and require HTTP 200.
  They keep the existing timeout.
- Studio keeps the full release notes available after you choose Later.

## 0.9.0

### Start here

- Install LumenSight Studio for the workspace, model editor and offline
  operator guide. The standalone editor is also available separately.
- Try Light study without an account or hardware. Move the observer, change
  eye height or raise a partition. Compare sightlines, undo an experiment
  and see how a late return to view affects the desk light.
- New properties start empty. Select your Home Assistant lights, confirm
  their zones and check camera coverage in Shadow before enabling automation.
  The controller keeps working locally during coordinator outages.
- Create properties in a reviewed household and pair each controller with
  the intended property. Check readiness before switching to active lighting.

### Before upgrading an existing deployment

- Save your work and recover interrupted drafts in this editor before
  opening a project in an older version.
- Follow the coordinator upgrade instructions in the deployment guide.
  Drain commands, stop every coordinator and back up PostgreSQL, object
  storage, controller volumes and keys together. Verify a restore, run the
  migration once and start matching replicas. Older writers cannot use
  the migrated database. Controllers can keep their last confirmed settings.
- The private stack now uses Silo for object storage. Test an existing
  download and a new publication on a restored copy before upgrading a
  MinIO volume. External S3 buckets need no change.
- Upgrade the inference worker before its controllers. Update the bound
  controller before relying on Local Shadow. Check the applied mode and
  device feedback before resuming automation.

### Find and control lights

- Press Ctrl+K or ⌘K to find properties, tools, lights, zones, cameras and
  sections. Exact IDs appear first. Use Ctrl+F or ⌘F to filter the current
  list. Search settings by keyboard and compare individual choices with
  their defaults.
- In Overview, follow a zone to its lights or a light to its zones. Filter
  activity and fixture history. Open the camera or occupancy section behind
  a warning. Pin live readings, show only issues and save a private snapshot.
- Compare automatic demand, a manual override and the last state reported
  by Home Assistant. Review an override before sending it. Owners and
  Managers can review several overrides and return them to Auto together.
  A stale confirmation cannot replace another operator’s newer choice.
- Add a light from the previous fixture receipt or open an existing one
  from the picker. Review hidden selections, undo individual assignments
  and confirm the selection again if the controller changes.
- Pause locally when the coordinator is unreachable. Review a confirmed
  pause after restarting Studio. A failed refresh keeps a successful action
  visible. Retrying an uncertain count correction or invitation reuses the
  original request. Studio and the editor retry brief Windows file locks
  without repeating account changes.

### Edit a room and check coverage

- Inspect a person’s eye position, sightline, obstruction and activation
  volume in plan or elevation. Use Cutaway to select objects behind walls
  without changing lighting behavior. Find linked objects, isolate them or
  preview up to 32 spaced copies and undo them together.
- Try a sample walk. Edit a waypoint’s time, position and gaze at the
  playhead, step between keyframes and return to the previous view.
  Reposition calibration markers on a local still or edit one coordinate
  at a time. Undo changes without retyping measurements.
- Review a mapping pass before applying it. Import legacy layouts into
  separate projects. Save a local copy or recover an earlier layout as a
  new revision. Background publishing leaves later edits in your draft.
  If confirmation is interrupted, check the writer’s active layout.
- Each editor window uses its own verified project copy. A stale window cannot
  overwrite a newer layout. Undo restores visibility and collections.
- Repeated picks on a voxel face select the same cell on ARM64. Large
  projects share unchanged geometry across undo and redo. Reconstruction
  and map loading use less memory. Saving reuses unchanged map data, and
  Vulkan reuses unchanged scenes.

### Lighting and camera behavior

- A fixture stays requested while any assigned zone needs it. Returning to
  view at the off deadline cancels the transition. Each zone uses the longest
  applicable delay across people who can see it. Leg position helps distinguish
  sitting from standing.
- Each camera batch gets its full collection window. A healthy camera can
  still establish visibility if another fails. Incomplete coverage cannot
  confirm an empty room. Mirror reflections are filtered before fusion.
  Portal crossings help track occupancy in blind sections. Outdoor tracking
  requires opt-in. Missing camera readings stay visible as missing.
- Sample each camera frame at most once and reduce decoder buffering for
  low frame rates. Fixed-camera video stays local by default. An Owner can
  opt individual cameras into encrypted, memory-only cloud inference.
- Light commands take less time on properties with long histories.
  Reconnecting controllers check only their own property for pending work.
  A replaced controller cannot interrupt its successor. Overrides and
  occupancy survive reconnects and restarts.

### Accounts, phone and updates

- Sign in through your browser or recover a damaged local login. Review
  sessions, sign out another device, export personal data and review account
  deletion. Owners can invite a successor. Resume authenticator enrollment
  or replace a lost authenticator with a spare recovery code and fresh proof.
- Match phones by device fingerprint. Revoke a local grant separately from
  signing out. Forgetting a pairing preserves encrypted mapping passes.
  Search saved passes, resume from acknowledged frames, retry uploads and
  review reconstruction previews. Verified frames avoid a second encoding.
- Use the phone to pin readings, inspect assigned zones and return to
  unfinished count edits. The phone source archive includes shared contracts
  and build instructions. Publisher-signed Android builds verify the update
  before asking Android to confirm installation.
- Studio and the phone ask once about checking GitHub at launch and daily.
  Keep checks manual with No thanks. Manage alerts and background downloads
  separately. In Application, read What’s new, review recent update attempts
  and choose Later to keep a verified download.
- Save edits, close the editor and choose Update and Restart. The same
  shortcut opens the updated version. Studio and the standalone editor
  check startup and attempt recovery on failure. Nightly uses a separate
  profile and shows its channel in the title.
- Export, import or reset preferences without losing personal data. Studio,
  Light study and the model editor remember their window positions.
- Manage a private Compose stack or connect an existing Railway environment.
  Pin service checks and compare later results. Save setup steps in the
  offline guide and return to the same instruction after troubleshooting.
  Both desktop channels include installers, portable archives and the guide.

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
