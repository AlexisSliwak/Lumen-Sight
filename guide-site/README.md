# Light Engine static guide

This directory is a self-contained, backend-free walkthrough for the Light
Engine spatial twin. It is part of the root Git repository.

```powershell
npm test
npm run dev
```

Operators run `scripts/activate.ps1` on Windows or
`bash scripts/activate.sh` on
macOS/Linux. Activation checks and updates the managed full graphical build,
then opens the project command center with Editor, Tests, Guide, Build &
Update, Diagnostics, and Exit actions. No global vcpkg setup or manual CMake
toolchain configuration is required. Compiled dependency archives are reused
from machine, repository, and configured team caches; MinGW avoids building an
unused second dependency variant. Activation prepares the runnable tools first,
then compiles only the selected test programs when checks are requested. The
reviewed Vulkan shaders are embedded, avoiding a multi-minute shader compiler
build on each clean workstation.

**Guide** is the recommended way to view this walkthrough: it builds the
current copy, starts a private local preview, opens the default browser, and
immediately returns to the command center. The persistent status strip keeps
the URL and running indicator visible. Choose Guide again to reopen, refresh,
or stop it. An occupied default port is replaced automatically, browser
failures retain a copyable address, and CLI shutdown leaves no background
process behind.
**Run Everything** includes the guide's `npm test` alongside all 22 CTest cases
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
number, and persistent `>` marker. The focused explanation stays in a fixed
detail row, while long lists use a terminal-height-aware viewport with a visible
range. Moving through Choose Tests therefore neither shifts the remaining rows
nor scrolls the whole screen. Rich activity pages paint complete frames at a
calm cadence without blank erase-before-paint flashes.
`NO_COLOR`/`CLICOLOR=0` preserve that focus treatment without color, and
`LUMEN_PLAIN=1` switches to the numbered line interface.

`npm run build` copies the reviewed static sources into `dist/`. The build uses
only Node.js built-ins and makes no network requests. The `.openai` project
identity is retained for provenance, but this guide is intentionally delivered
and tested locally. The build also includes the guide's Light Engine social
preview card for rich link unfurls and a deterministic Sites worker that serves
the same reviewed HTML, CSS, JavaScript, and image without adding a backend.

The v0.7 walkthrough covers managed one-command project activation, the
project command center and its background guide indicator, the interactive
mobile-capture guide, traditional
editor menu, Blender-inspired Object Explorer, opaque filled geometry, eight
editor tools including Knife and PATH, six primitive shapes, multi-part people
with programmable position and gaze routes, the deterministic bottom timeline,
direct zone sight lines, stable widescreen projection, partial zone-volume
sampling, constrained snap movement, and Graphics Options. The same SDL3/Dear
ImGui graphical editor runs on Windows, Linux, and macOS. It prefers Vulkan 1.1
through volk and VMA, uses MoltenVK over Metal on macOS, uploads
camera-relative batches only when they change, and retains a portable
SDL/software renderer when Vulkan cannot present.

Graphics Options includes Auto/Vulkan/Portable backend selection, explicit GPU,
presentation and frame caps, one to three frames in flight, render scale, MSAA,
UI scale, Performance/Balanced/Quality presets, Apply/Revert, and live
telemetry. Preferences are per-user rather than project data. Developers can
inspect negotiation with `lumen_editor_native --graphics-info` or validate
three frames with
`lumen_editor_native --smoke-test --renderer=portable|vulkan`. The graphical
dependencies are installed from the root `vcpkg.json`; reviewed Vulkan 1.1
SPIR-V is embedded instead of requiring builders to compile glslang. macOS GPU
rendering also needs an installed MoltenVK runtime. The portable SDL/ImGui
editor can be built without the manifest's default Vulkan feature.

The capture/reconstruction section distinguishes the implemented simulator from
the production adapter contract. The built-in inference fixture does not read
camera pixels, no person/pose model is installed, and no image-to-light bridge
is presented as complete. The mobile section mirrors the current Flutter screen:
operators can try capture and offline state changes, then follow the documented
launch, pairing-state, walkthrough, and finish-pass workflow. It explicitly
labels camera pixels, production credentials, platform AR bindings, and person
detection as future adapter work.
