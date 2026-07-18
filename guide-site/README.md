# Light Engine static guide

This directory is a self-contained, backend-free walkthrough for the Light
Engine spatial twin. It is part of the root Git repository.

```powershell
npm test
npm run dev
```

Operators can also run `build/lumen` (`build/lumen.exe` on Windows) with no
arguments from the repository root. The interactive dashboard provides Quick
Check, Scenario Tests, Choose Tests, Run Everything, Open Editor, Help, and
Exit. **Run Everything** includes the guide's `npm test` alongside all 18 CTest
cases and the Flutter tests. When Node.js/npm or Flutter is unavailable, the
dashboard lists relevant package managers and marks which are installed. It
asks separately before setting up a missing manager and before installing the
dependency, shows the exact fixed commands and sources, and retains the
official manual-installation option.

Interactive selections use a high-contrast focused card, warm accent, visible
number, and persistent `>` marker. The focused explanation appears directly
below the choice. `NO_COLOR`/`CLICOLOR=0` preserve that focus treatment without
color, and `LUMEN_PLAIN=1` switches to the numbered line interface.

`npm run build` copies the reviewed static sources into `dist/`. The build uses
only Node.js built-ins and makes no network requests. The `.openai` project
identity is retained for provenance, but this guide is intentionally delivered
and tested locally.

The v0.7 walkthrough covers the traditional editor menu, Blender-inspired
Object Explorer, opaque filled geometry, eight editor tools including Knife and
PATH, six primitive shapes, multi-part people with programmable position and
gaze routes, the deterministic bottom timeline, direct zone sight lines, stable
widescreen projection, partial zone-volume sampling, and constrained snap
movement. The native viewport also reuses render targets and uses closed-solid
face culling plus scanline depth updates so close-up objects remain responsive
without changing depth ownership.
