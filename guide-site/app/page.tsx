"use client";

import { useState } from "react";

const buildCommands = `cmake -S . -B build -G "MinGW Makefiles" -DCMAKE_BUILD_TYPE=Debug
cmake --build build -j 4
ctest --test-dir build --output-on-failure`;

const runCommands = `./build/lumen_sim.exe scenarios/02_dynamic_door.sim --ascii
./build/lumen_sim.exe scenarios/01_hysteresis.sim --trace work/hysteresis.jsonl`;

const scenarios = [
  {
    id: "hysteresis",
    label: "Blink protection",
    title: "Look away. Look back. Keep the light steady.",
    note: "A short empty frame starts PENDING_OFF. A new sighting before the deadline cancels it.",
    code: `at 0 observe camera=hall actor=alex \\
  pos=3,1.6,5 gaze=1,0,0 \\
  confidence=0.95 posture=standing
at 0 expect light=kitchen:on

at 100ms frame
at 100ms expect light=kitchen:pending_off

at 1.5s observe camera=hall actor=alex \\
  pos=3,1.6,5 gaze=1,0,0
at 1.5s expect light=kitchen:on`,
  },
  {
    id: "door",
    label: "Dynamic door",
    title: "Prove the doorway is open for this frame.",
    note: "A camera sighting through a stale dynamic obstacle creates a narrow, frame-local carving corridor.",
    code: `obstacle id=door min=4,0,4.4 max=4.2,2.6,5.6 \\
  material=solid dynamic=true active=true

at 0 observe camera=left_cam actor=alex \\
  pos=6,1.5,5 gaze=-1,0,0
at 0 expect corridors=1 visible=left_room

at 200ms obstacle id=door active=false
at 200ms expect light=left_room:on`,
  },
  {
    id: "fusion",
    label: "Camera fusion",
    title: "One person, two cameras, one winning gaze.",
    note: "Nearby observations form one target group. Confidence elects the winner; gaze vectors are never averaged.",
    code: `at 0 observe camera=cam_a actor=alex \\
  pos=5,1.5,3 gaze=1,0,0 confidence=0.65
at 0 observe camera=cam_b actor=alex \\
  pos=5.1,1.5,3 gaze=1,0,0 confidence=0.94

at 0 expect tracks=1 source=cam_b

at 100ms observe camera=cam_a actor=ghost \\
  pos=9,1.5,3 gaze=1,0,0 confidence=0.99
at 100ms expect tracks=0 rejected=1`,
  },
  {
    id: "posture",
    label: "Posture policy",
    title: "A couch should not behave like a hallway.",
    note: "Rest zones remember the last trusted posture. Sitting applies a 10× off-delay multiplier.",
    code: `zone id=couch min=6,0,4 max=7,2.5,6 \\
  category=rest on_ms=0 off_ms=1s

at 0 observe camera=cam actor=alex \\
  pos=3,1,5 gaze=1,0,0 posture=sitting
at 100ms frame

at 1.099s expect light=couch:pending_off
at 10.1s expect light=couch:off`,
  },
];

const nav = [
  ["start", "Start here"],
  ["flow", "How it works"],
  ["structure", "Project map"],
  ["scenarios", "Write scenarios"],
  ["reference", "Event reference"],
  ["extend", "Connect hardware"],
];

function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <button className="copy-button" onClick={copy} aria-label={`Copy ${label.toLowerCase()}`}>
      <span>{copied ? "Copied" : label}</span>
      <span aria-hidden="true">{copied ? "✓" : "⌘"}</span>
    </button>
  );
}

function CodeBlock({
  children,
  label,
  copyValue,
}: {
  children: string;
  label: string;
  copyValue?: string;
}) {
  return (
    <div className="code-window">
      <div className="code-bar">
        <span className="traffic"><i /><i /><i /></span>
        <span>{label}</span>
        <CopyButton value={copyValue ?? children} />
      </div>
      <pre><code>{children}</code></pre>
    </div>
  );
}

export default function Home() {
  const [activeScenario, setActiveScenario] = useState(scenarios[0].id);
  const selected = scenarios.find((scenario) => scenario.id === activeScenario) ?? scenarios[0];

  return (
    <main>
      <header className="topbar">
        <a className="brand" href="#top" aria-label="LumenSight guide home">
          <span className="brand-mark" aria-hidden="true">L</span>
          <span>LumenSight</span>
        </a>
        <span className="topbar-label">Operator guide · v0.1</span>
        <a className="topbar-action" href="#start">Run your first test <span>↓</span></a>
      </header>

      <aside className="rail" aria-label="Page sections">
        <div className="rail-line" />
        {nav.map(([id, label], index) => (
          <a href={`#${id}`} key={id}>
            <span>{String(index + 1).padStart(2, "0")}</span>
            {label}
          </a>
        ))}
      </aside>

      <div className="page-shell" id="top">
        <section className="hero">
          <div className="eyebrow"><span /> Hardware-free systems testing</div>
          <h1>Make the invisible<br /><em>testable.</em></h1>
          <p className="hero-copy">
            LumenSight turns camera sightings, gaze, doors, mirrors, posture,
            and time into deterministic light commands—without a camera or bulb
            connected.
          </p>
          <div className="hero-actions">
            <a className="primary-button" href="#start">Start in 90 seconds <span>↘</span></a>
            <a className="text-link" href="#structure">Explore the architecture <span>→</span></a>
          </div>
          <div className="hero-stats">
            <div><strong>C++20</strong><span>portable core</span></div>
            <div><strong>0</strong><span>runtime dependencies</span></div>
            <div><strong>5 / 5</strong><span>test suites passing</span></div>
          </div>

          <div className="hero-orbit" aria-hidden="true">
            <div className="orbit-ring ring-one" />
            <div className="orbit-ring ring-two" />
            <div className="orbit-person">P</div>
            <div className="gaze-beam" />
            <div className="orbit-zone"><span>ZONE</span><b>ON</b></div>
            <span className="orbit-label label-camera">CAMERA</span>
            <span className="orbit-label label-ray">VISIBILITY RAY</span>
          </div>
        </section>

        <section className="content-section start-section" id="start">
          <div className="section-kicker">01 · Start here</div>
          <div className="section-heading">
            <h2>From source to signal<br />in four moves.</h2>
            <p>You only need CMake and a C++ compiler. The simulator controls time, so a ten-minute behavior test finishes instantly.</p>
          </div>

          <div className="quick-grid">
            <article className="step-card">
              <span className="step-number">01</span>
              <h3>Open the project</h3>
              <p>Use a terminal at the folder containing <code>CMakeLists.txt</code>.</p>
              <div className="mini-path">lumen-sight /</div>
            </article>
            <article className="step-card wide">
              <span className="step-number">02</span>
              <h3>Build & verify</h3>
              <p>Configure, compile, and run every unit and scenario test.</p>
              <CodeBlock label="PowerShell" copyValue={buildCommands}>{buildCommands}</CodeBlock>
            </article>
            <article className="step-card">
              <span className="step-number">03</span>
              <h3>Run a story</h3>
              <p>Choose one of the four included scenarios.</p>
              <div className="scenario-pills">
                <span>blink</span><span>door</span><span>mirror</span><span>posture</span>
              </div>
            </article>
            <article className="step-card wide accent-card">
              <span className="step-number">04</span>
              <h3>See what the engine saw</h3>
              <p>Add an ASCII world view or write a JSONL trace for later analysis.</p>
              <CodeBlock label="Run the simulator" copyValue={runCommands}>{runCommands}</CodeBlock>
            </article>
          </div>
        </section>

        <section className="content-section" id="flow">
          <div className="section-kicker">02 · How it works</div>
          <div className="section-heading">
            <h2>One event.<br />Six guarded stages.</h2>
            <p>The core keeps geometry, camera fusion, timing, and output separate. Each boundary is independently testable.</p>
          </div>

          <div className="pipeline" role="list">
            {[
              ["01", "Observe", "Synthetic or future edge-camera frames"],
              ["02", "Validate", "Depth, bounds, wall, and mirror checks"],
              ["03", "Fuse", "Group positions; elect confidence winner"],
              ["04", "Resolve", "Direct, carved, and reflected visibility"],
              ["05", "Debounce", "Per-zone asymmetric timers"],
              ["06", "Command", "Trace now; Home Assistant later"],
            ].map(([number, title, text], index) => (
              <article className="pipeline-card" role="listitem" key={title}>
                <span>{number}</span>
                <h3>{title}</h3>
                <p>{text}</p>
                {index < 5 && <i aria-hidden="true">→</i>}
              </article>
            ))}
          </div>

          <div className="principle-grid">
            <article>
              <span className="symbol">◎</span>
              <h3>Deterministic time</h3>
              <p>No sleeps or wall-clock reads. A visibility update at the exact off deadline wins.</p>
            </article>
            <article>
              <span className="symbol">◇</span>
              <h3>Safe carving</h3>
              <p>Only dynamic obstacles can be carved, and sensor proof expires on the next frame.</p>
            </article>
            <article>
              <span className="symbol">↗</span>
              <h3>Winner-take-all gaze</h3>
              <p>Confidence elects a camera. Conflicting gaze vectors are never averaged.</p>
            </article>
          </div>
        </section>

        <section className="content-section" id="structure">
          <div className="section-kicker">03 · Project map</div>
          <div className="section-heading">
            <h2>Know where to look.</h2>
            <p>The project is intentionally small. Public contracts live in <code>include/</code>; behavior lives in <code>src/</code>; stories live in <code>scenarios/</code>.</p>
          </div>

          <div className="file-map">
            <div className="tree-panel" aria-label="Project directory tree">
              <div className="tree-head"><span>PROJECT</span><span>lumen-sight/</span></div>
              <ul>
                <li className="folder open"><b>include/lumen/</b><small>public API</small></li>
                <li className="child"><span>engine.hpp</span><small>spatial + state contracts</small></li>
                <li className="child"><span>math.hpp</span><small>Vec3, AABB, intersections</small></li>
                <li className="child"><span>model.hpp</span><small>zones, tracks, observations</small></li>
                <li className="child"><span>scenario.hpp</span><small>runner API</small></li>
                <li className="folder open"><b>src/</b><small>implementation</small></li>
                <li className="child"><span>engine.cpp</span><small>fusion, visibility, hysteresis</small></li>
                <li className="child"><span>scenario.cpp</span><small>DSL parser + assertions</small></li>
                <li className="child"><span>main.cpp</span><small>lumen_sim CLI</small></li>
                <li className="folder"><b>scenarios/</b><small>acceptance stories</small></li>
                <li className="folder"><b>tests/</b><small>focused unit tests</small></li>
                <li className="folder"><b>docs/</b><small>contracts + reference</small></li>
              </ul>
            </div>

            <div className="map-notes">
              <article><span>Core rule 01</span><h3>The core never touches hardware.</h3><p>Real cameras become <code>Observation</code> values. Real bulbs consume <code>LightCommand</code> values.</p></article>
              <article><span>Core rule 02</span><h3>Scenarios are executable requirements.</h3><p>An <code>expect</code> failure returns a nonzero exit code, which makes every story CI-ready.</p></article>
              <article><span>Core rule 03</span><h3>Filters run before fusion.</h3><p>A high-confidence mirror ghost is rejected before it can beat a real camera in the election.</p></article>
            </div>
          </div>
        </section>

        <section className="content-section" id="scenarios">
          <div className="section-kicker">04 · Write scenarios</div>
          <div className="section-heading">
            <h2>Describe the world.<br />Then bend it.</h2>
            <p>A <code>.sim</code> file has two halves: declarations establish the home; timestamped events change it and assert the response.</p>
          </div>

          <div className="anatomy-grid">
            <CodeBlock label="my_first_test.sim">{`# 1. Declare the world
world min=0,0,0 max=10,3,10
camera id=hall pos=1,2,5
zone id=kitchen min=6,0,4 max=7,2.5,6 \\
  category=task on_ms=0 off_ms=3s

# 2. Inject events at virtual timestamps
at 0 observe camera=hall actor=alex \\
  pos=3,1.6,5 gaze=1,0,0 \\
  confidence=0.95 posture=standing

# 3. Assert the exact outcome
at 0 expect light=kitchen:on \\
  visible=kitchen command=kitchen:on

at 100ms frame
at 100ms expect light=kitchen:pending_off`}</CodeBlock>
            <div className="anatomy-notes">
              <article><span>1</span><div><h3>Declarations</h3><p>World bounds, cameras, light zones, obstacles, and engine tuning.</p></div></article>
              <article><span>2</span><div><h3>Events</h3><p>Observations, empty frames, door changes, and readable notes.</p></div></article>
              <article><span>3</span><div><h3>Assertions</h3><p>Light state, visible zones, fused tracks, winning source, carve corridors, and rejected frames.</p></div></article>
              <div className="tip"><b>Tip</b><p>Use <code>at +50ms</code> to schedule relative to the previous line.</p></div>
            </div>
          </div>

          <div className="recipe-heading">
            <div><span>Included recipes</span><h3>Steal a story, change the numbers.</h3></div>
            <span className="recipe-count">04 / 04</span>
          </div>
          <div className="scenario-tabs" role="tablist" aria-label="Scenario recipes">
            {scenarios.map((scenario) => (
              <button
                key={scenario.id}
                role="tab"
                aria-selected={activeScenario === scenario.id}
                onClick={() => setActiveScenario(scenario.id)}
              >
                {scenario.label}
              </button>
            ))}
          </div>
          <article className="scenario-view">
            <div className="scenario-copy">
              <span className="scenario-index">{String(scenarios.findIndex((s) => s.id === selected.id) + 1).padStart(2, "0")}</span>
              <h3>{selected.title}</h3>
              <p>{selected.note}</p>
              <a href="#reference">Decode every keyword <span>→</span></a>
            </div>
            <CodeBlock label={`${selected.id}.sim`}>{selected.code}</CodeBlock>
          </article>
        </section>

        <section className="content-section" id="reference">
          <div className="section-kicker">05 · Event reference</div>
          <div className="section-heading">
            <h2>The small vocabulary<br />behind every test.</h2>
            <p>Commands are line-oriented, comments start with <code>#</code>, vectors use meters, and time accepts milliseconds or seconds.</p>
          </div>

          <div className="reference-grid">
            <article>
              <span className="reference-type">DECLARE</span>
              <h3>world</h3><code>min=0,0,0 max=10,3,10</code>
              <p>Sets the valid spatial boundary.</p>
            </article>
            <article>
              <span className="reference-type">DECLARE</span>
              <h3>camera</h3><code>id=hall pos=1,2,5</code>
              <p>Adds a calibrated camera origin.</p>
            </article>
            <article>
              <span className="reference-type">DECLARE</span>
              <h3>zone</h3><code>category=rest off_ms=5s</code>
              <p>Defines a light volume and timing policy.</p>
            </article>
            <article>
              <span className="reference-type">DECLARE</span>
              <h3>obstacle</h3><code>dynamic=true active=true</code>
              <p>Adds solid or mirrored geometry.</p>
            </article>
            <article>
              <span className="reference-type event">EVENT</span>
              <h3>observe</h3><code>camera=hall gaze=1,0,0</code>
              <p>Injects a person sighting into a fusion frame.</p>
            </article>
            <article>
              <span className="reference-type event">EVENT</span>
              <h3>frame</h3><code>at 100ms frame</code>
              <p>Injects an empty camera frame or dropout.</p>
            </article>
            <article>
              <span className="reference-type event">EVENT</span>
              <h3>obstacle</h3><code>id=door active=false</code>
              <p>Opens, closes, adds, or removes occlusion.</p>
            </article>
            <article>
              <span className="reference-type assert">ASSERT</span>
              <h3>expect</h3><code>light=kitchen:on</code>
              <p>Verifies state and fails the process if wrong.</p>
            </article>
          </div>

          <div className="assertion-strip">
            <span>ASSERTABLE</span>
            {["light", "visible", "tracks", "source", "corridors", "rejected", "command"].map((item) => <code key={item}>{item}=</code>)}
          </div>
        </section>

        <section className="content-section" id="extend">
          <div className="section-kicker">06 · Connect hardware later</div>
          <div className="section-heading">
            <h2>Keep the oracle.<br />Swap the edges.</h2>
            <p>The simulator is the behavioral reference. Production integrations translate into and out of its two small contracts.</p>
          </div>

          <div className="adapter-diagram">
            <article className="adapter edge-adapter">
              <span>INPUT ADAPTER</span>
              <h3>OpenCV · DepthAI · gRPC</h3>
              <p>Calibrate real pose output into world-space observations.</p>
            </article>
            <div className="contract-arrow"><span>Observation</span><i>→</i></div>
            <article className="core-box">
              <div className="core-pulse" />
              <span>PORTABLE CORE</span>
              <h3>lumen_core</h3>
              <p>Pure C++20 · deterministic · no network</p>
            </article>
            <div className="contract-arrow"><span>LightCommand</span><i>→</i></div>
            <article className="adapter output-adapter">
              <span>OUTPUT ADAPTER</span>
              <h3>Home Assistant · Matter</h3>
              <p>Turn validated state changes into device commands.</p>
            </article>
          </div>

          <div className="final-callout">
            <div>
              <span>THE GOLDEN RULE</span>
              <h3>Make every real-world bug<br />a synthetic scenario first.</h3>
            </div>
            <a className="primary-button dark-button" href="#scenarios">Write the next test <span>↗</span></a>
          </div>
        </section>

        <footer>
          <div className="brand footer-brand"><span className="brand-mark">L</span><span>LumenSight</span></div>
          <p>Visibility-driven lighting, made deterministic.</p>
          <a href="#top">Back to top ↑</a>
        </footer>
      </div>
    </main>
  );
}
