# LumenSight

LumenSight is a deterministic, hardware-free simulator for visibility-driven
smart lighting. It models the latency-sensitive parts in C++20:

- camera observation validation and reflection-ghost rejection;
- multi-camera spatial deduplication and confidence-based winner election;
- posture-dependent gaze frustums;
- frame-local carving through stale dynamic occluders such as doors;
- direct and single-bounce mirror visibility;
- per-zone asymmetric on/off hysteresis;
- exact virtual-time scheduling with no sleeps or wall-clock dependence.

The simulator emits light commands instead of contacting real devices. A scenario
can therefore reproduce a blink, camera dropout, door transition, posture change,
mirror reflection, or conflicting camera reports in milliseconds and assert the
result.

## Build and test

On this Windows workspace:

```powershell
cmake -S . -B build -G "MinGW Makefiles" -DCMAKE_BUILD_TYPE=Debug
cmake --build build -j 4
ctest --test-dir build --output-on-failure
```

Or run the convenience script:

```powershell
./scripts/verify.ps1
```

GCC, Clang, and MSVC are supported. The core has no third-party runtime
dependencies.

## Run a simulation

```powershell
./build/lumen_sim.exe scenarios/02_dynamic_door.sim --ascii
./build/lumen_sim.exe scenarios/01_hysteresis.sim --trace work/hysteresis.jsonl
```

A trace is JSON Lines: one self-contained record per virtual timestamp. It is
suitable for plotting, regression comparison, or replay into another service.
An embedded `expect` failure makes the process return a nonzero exit code, so
every `.sim` file can be a CTest/CI test.

## A small scenario

```text
world min=0,0,0 max=10,3,10
camera id=hall pos=1,2,5
zone id=kitchen min=6,0,4 max=7,2.5,6 category=task on_ms=0 off_ms=3s

at 0 observe camera=hall actor=alex pos=3,1.6,5 gaze=1,0,0 \
    confidence=0.95 posture=standing
at 0 expect light=kitchen:on visible=kitchen

at 100ms frame
at 100ms expect light=kitchen:pending_off
at 3.1s expect light=kitchen:off command=kitchen:off
```

See [docs/scenario-reference.md](docs/scenario-reference.md) for every declaration,
event, and assertion.

## Project layout

```text
include/lumen/       Public C++ core API
src/                 Spatial engine, controller, scenario runner, CLI
scenarios/           Readable end-to-end simulations with inline assertions
tests/               Fast focused unit tests
docs/                Architecture and simulator reference
scripts/verify.ps1   Configure, build, and test in one command
guide-site/           Responsive visual operator guide and its site tests
outputs/              Reproducible packaged deliverables (not tracked by Git)
```

## Visual operator guide

The complete walkthrough is maintained alongside the engine in `guide-site/`.
It covers the build flow, processing pipeline, directory map, scenario DSL,
included recipes, event reference, and production adapter seams.

```powershell
cd guide-site
npm install
npm run dev
```

Run `npm test` in that directory to build the site and verify its server-rendered
content, metadata, interactions, and responsive safeguards. The guide retains
its Sites project identity in `guide-site/.openai/hosting.json`; it is source
controlled by this root repository rather than a nested Git repository.

## Path to physical hardware

The simulator is the reference behavior, not a disposable mock. A production
edge adapter should convert OpenCV/DepthAI pose output into `Observation`.
An output adapter should translate `LightCommand` into Home Assistant/Matter
commands. Neither adapter belongs inside the deterministic core.

OpenVDB and Embree are sensible later optimizations for a scanned home mesh.
The current AABB implementation deliberately keeps the first vertical slice
portable and testable. Replace the `segmentBlocked` and zone intersection
implementation behind the same contracts once profiling shows the need.

The design and its deliberate corrections to the original AI discussion are in
[docs/architecture.md](docs/architecture.md).
