# Light Engine static guide

This directory is a self-contained, backend-free walkthrough for the Light
Engine spatial twin. It is part of the root Git repository.

```powershell
npm test
npm run dev
```

Operators can also run `build/lumen` (`build/lumen.exe` on Windows) with no
arguments from the repository root. The interactive dashboard provides Quick
Check, Scenario Tests, Choose Tests, Run Everything, Open Editor, Open Guide,
Help, and Exit. **Open Guide** is the recommended way to view this walkthrough:
it builds the current copy, starts a private local preview, and opens the
default browser. The local address remains visible; `O` reopens the browser,
and `Q` or `Esc` closes the preview and returns to the dashboard. An occupied
default port is replaced automatically, browser failures retain a copyable
address, and the managed preview leaves no background process behind.
**Run Everything** includes the guide's `npm test` alongside all 18 CTest cases
and the Flutter tests. When Node.js/npm or Flutter is unavailable, the
dashboard lists relevant package managers and marks which are installed. It
asks separately before setting up a missing manager and before installing the
dependency, shows the exact fixed commands and sources, and retains the
official manual-installation option.

Windows installs request administrator permission through the standard UAC
dialog only when it is needed and not already active. Download progress remains
visible. Failed Chocolatey installs return to the dashboard with a
plain-language reason, useful error lines, the exit code, and full log path.
Lumen elevates only Chocolatey resolved from its protected machine
installation; WinGet remains at normal integrity and lets its package installer
own any UAC prompt.

After a Windows install, Lumen reloads the machine and user `PATH`, preserves
the paths inherited by its current process, rescans known manager locations,
and continues the pending check in the same console. An external parent
terminal keeps its own process environment until that shell refreshes it; this
does not interrupt Lumen, and Codex does not need to restart.

Every operation that can take noticeable time now has a live state card.
Compiled checks, guide tests, `flutter pub get`, and Flutter tests show a
heartbeat, elapsed time, overall step, latest useful output, and cancellation
guidance. Installers, browser handoffs, and editor sessions clearly say when
Lumen is waiting for the operator. All success, failure, incomplete,
cancellation, invalid-input, and report branches use persistent text labels and
provide a next action without requiring technical knowledge.

Interactive selections use a high-contrast focused card, warm accent, visible
number, and persistent `>` marker. The focused explanation appears directly
below the choice. `NO_COLOR`/`CLICOLOR=0` preserve that focus treatment without
color, and `LUMEN_PLAIN=1` switches to the numbered line interface.

`npm run build` copies the reviewed static sources into `dist/`. The build uses
only Node.js built-ins and makes no network requests. The `.openai` project
identity is retained for provenance, but this guide is intentionally delivered
and tested locally. The build also includes the guide's Light Engine social
preview card for rich link unfurls and a deterministic Sites worker that serves
the same reviewed HTML, CSS, JavaScript, and image without adding a backend.

The v0.7 walkthrough covers the interactive mobile-capture guide, traditional
editor menu, Blender-inspired
Object Explorer, opaque filled geometry, eight editor tools including Knife and
PATH, six primitive shapes, multi-part people with programmable position and
gaze routes, the deterministic bottom timeline, direct zone sight lines, stable
widescreen projection, partial zone-volume sampling, and constrained snap
movement. The native Windows viewport now prefers a double-buffered Direct3D 11
backend. It uploads camera-relative floats once per changed scene, batches the
grid, opaque faces, and constant-width edges into two depth-tested draw calls,
and reuses static batches for telemetry-only frames. Native controls share the
GDI-compatible swap-chain surface, and resize, device-loss, or hardware setup
failure retains the software depth renderer.

The capture/reconstruction section distinguishes the implemented simulator from
the production adapter contract. The built-in inference fixture does not read
camera pixels, no person/pose model is installed, and no image-to-light bridge
is presented as complete. The mobile section mirrors the current Flutter screen:
operators can try capture and offline state changes, then follow the documented
launch, pairing-state, walkthrough, and finish-pass workflow. It explicitly
labels camera pixels, production credentials, platform AR bindings, and person
detection as future adapter work.
