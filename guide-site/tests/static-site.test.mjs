import assert from "node:assert/strict";
import { access, readFile, stat } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("builds a complete static Light Engine walkthrough", async () => {
  const [html, css, script, packageText] = await Promise.all([
    readFile(new URL("dist/index.html", root), "utf8"),
    readFile(new URL("dist/styles.css", root), "utf8"),
    readFile(new URL("dist/app.js", root), "utf8"),
    readFile(new URL("package.json", root), "utf8"),
  ]);
  const packageVersion = JSON.parse(packageText).version;

  assert.match(html, /<title>Light Engine — Spatial Twin Guide<\/title>/);
  assert.match(
    html,
    new RegExp(`SPATIAL TWIN / v${packageVersion.replaceAll(".", "\\.")}`),
  );
  assert.match(html, /A world without floors/);
  assert.match(html, /Build it\. Scan it\.<br><em>Simulate everything\.<\/em>/);
  assert.match(html, /id="quickstart"/);
  assert.match(html, /id="world-model"/);
  assert.match(html, /id="editor"/);
  assert.match(html, /id="simulation"/);
  assert.match(html, /lumen_editor_native/);
  assert.match(html, /MMB drag/);
  assert.match(html, /Select and reshape/);
  assert.match(html, /Add, erase, and paint/);
  assert.match(html, /Place a component/);
  assert.match(html, /Author an irregular zone/);
  assert.match(html, /Organize, inspect, and save/);
  assert.match(html, /OBJECT/);
  assert.match(html, /VERTEX/);
  assert.match(html, /EDGE/);
  assert.match(html, /FACE/);
  assert.match(html, /\+ FACE/);
  assert.match(html, /DOOR/);
  assert.match(html, /SLIDE/);
  assert.match(html, /WINDOW/);
  assert.match(html, /MIRROR/);
  assert.match(html, /PERSON/);
  assert.match(html, /SPHERE/);
  assert.match(html, /CYLINDER/);
  assert.match(html, /CONE/);
  assert.match(html, /6 ZONE/);
  assert.match(html, /Alt\+LMB/);
  assert.match(html, /EDIT SELECTED/);
  assert.match(html, /never deletes a whole component or surface/);
  assert.match(html, /typed, editable spatial meshes/);
  assert.match(html, /Double LMB/);
  assert.match(html, /Cancel operation \+ undo/);
  assert.match(html, /scenario-editor/);
  assert.match(html, /Toggle current element/);
  assert.match(html, /Ctrl LMB/);
  assert.match(html, /Add \/ remove implied vertices/);
  assert.match(html, /one for a vertex, two for an edge, every corner of a face, or the whole object/);
  assert.match(html, /<b>MOVE<\/b>.*<b>ROTATE<\/b>.*<b>SCALE<\/b>/s);
  assert.match(html, /color- and label-coded X\/Y\/Z gizmo/);
  assert.match(html, /Shift drag<\/kbd><span>0\.1 precision/);
  assert.match(html, /fine control at 0\.1 sensitivity/);
  assert.doesNotMatch(html, /quantiz(?:e|ed|ation)|0\.1 increments/i);
  assert.match(html, /freezes the selected vertices/);
  assert.match(html, /FROM → TO/);
  assert.match(html, /<code>TO − FROM<\/code>/);
  assert.match(html, /X AXIS/);
  assert.match(html, /Y AXIS/);
  assert.match(html, /Z AXIS/);
  assert.match(html, /Move while snapping/);
  assert.match(html, /<kbd>RMB<\/kbd><span>Cancel active operation/);
  assert.match(html, /<kbd>Shift F10<\/kbd><span>RMB keyboard equivalent/);
  assert.match(html, /Object mode \+ deletable selection/);
  assert.match(html, /Extrude one selected face/);
  assert.match(html, /editor legend is contextual/i);
  assert.match(html, /Object Explorer/);
  assert.match(html, /HIDDEN OBJECTS/);
  assert.match(html, /nested folders/);
  assert.match(html, /DISPLAY FRAMERATE/);
  assert.match(html, /TOP LEFT/);
  assert.match(html, /BOTTOM RIGHT/);
  assert.match(html, /File → Save/);
  assert.match(html, /Open Layout/);
  assert.match(html, /New Default Home/);
  assert.match(html, /data-axis="X"/);
  assert.match(html, /data-axis="Y"/);
  assert.match(html, /data-axis="Z"/);
  assert.match(html, /four implied vertices selected/);
  assert.doesNotMatch(html, /Shift<\/kbd> while dragging to move it vertically/);
  assert.doesNotMatch(html, /Door open 64%|CALIBRATION|fake-slider/);
  assert.doesNotMatch(html, /camera edit, and ML patch is a\s+transaction/);
  assert.match(html, /XY, XZ, and YZ grids/);
  assert.match(html, /clipped translucent overlay/);
  assert.match(html, /complete camera frustum/);
  assert.match(html, /05_continuous_space\.sim/);
  assert.match(html, /08_person_zone_visibility\.sim/);
  assert.match(html, /partially exposed zone/);
  assert.match(html, /aria-label="Guide sections"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /aria-controls="scenario-panel"/);
  assert.match(html, /aria-labelledby="scenario-tab-sheet"/);
  assert.match(html, /tabindex="-1"/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /@media print/);
  assert.match(css, /\.transform-gizmo/);
  assert.match(css, /\.selection-vertex/);
  assert.match(css, /\.snap-readout/);
  assert.match(script, /navigator\.clipboard/);
  assert.match(script, /aria-live/);
  assert.match(script, /ArrowRight/);
  assert.match(script, /candidate\.tabIndex/);
  assert.match(script, /IntersectionObserver/);
  assert.doesNotMatch(html + css + script, /codex-preview|database|Sign in/);
});

test("contains only local static assets and no server runtime", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  assert.doesNotMatch(html, /https?:\/\/[^"]+\.(js|css)/);
  assert.doesNotMatch(html, /<script[^>]+type="module"[^>]+src="https:/);
  await access(new URL("dist/styles.css", root));
  await access(new URL("dist/app.js", root));
  assert.ok((await stat(new URL("dist/index.html", root))).size > 20_000);
  await assert.rejects(access(new URL("app/chatgpt-auth.ts", root)));
  await assert.rejects(access(new URL("db/schema.ts", root)));
  await assert.rejects(access(new URL("worker/index.ts", root)));
});
