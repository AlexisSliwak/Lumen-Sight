import assert from "node:assert/strict";
import { access, readFile, stat } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("builds a complete static Light Engine walkthrough", async () => {
  const [html, css, script] = await Promise.all([
    readFile(new URL("dist/index.html", root), "utf8"),
    readFile(new URL("dist/styles.css", root), "utf8"),
    readFile(new URL("dist/app.js", root), "utf8"),
  ]);

  assert.match(html, /<title>Light Engine — Spatial Twin Guide<\/title>/);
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
  assert.match(html, /OBJECT/);
  assert.match(html, /VERTEX/);
  assert.match(html, /EDGE/);
  assert.match(html, /FACE/);
  assert.match(html, /\+ FACE/);
  assert.match(html, /DOOR/);
  assert.match(html, /SLIDE/);
  assert.match(html, /WINDOW/);
  assert.match(html, /MIRROR/);
  assert.match(html, /6 ZONE/);
  assert.match(html, /Alt\+click/);
  assert.match(html, /EDIT SELECTED/);
  assert.match(html, /never deletes a whole component or surface/);
  assert.match(html, /typed, editable spatial meshes/);
  assert.match(html, /Double LMB/);
  assert.match(html, /Cancel drag \+ undo/);
  assert.match(html, /scenario-editor/);
  assert.doesNotMatch(html, /<kbd>G<\/kbd><span>Translate/);
  assert.doesNotMatch(html, /Door open 64%|CALIBRATION|fake-slider/);
  assert.doesNotMatch(html, /camera edit, and ML patch is a\s+transaction/);
  assert.match(html, /XY, XZ, and YZ grids/);
  assert.match(html, /clipped translucent overlay/);
  assert.match(html, /complete camera frustum/);
  assert.match(html, /05_continuous_space\.sim/);
  assert.match(html, /aria-label="Guide sections"/);
  assert.match(html, /role="tabpanel"/);
  assert.match(html, /aria-controls="scenario-panel"/);
  assert.match(html, /aria-labelledby="scenario-tab-sheet"/);
  assert.match(html, /tabindex="-1"/);
  assert.match(css, /@media \(max-width: 760px\)/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  assert.match(css, /@media print/);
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
