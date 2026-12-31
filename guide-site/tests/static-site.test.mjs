import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {mountSettings} from "../guide-settings.js";
import {archiveFormat, guideDestinations, parseArchive, parseBuild, parseProfile, replaceProgress, scenarioExample, searchContent, searchGuide, searchText, selectRelease, setupLinks, shortcutPattern} from "../guide-state.js";

const root = new URL("../", import.meta.url);
const releaseVersion = process.env.LUMEN_RELEASE_VERSION || process.env.LUMEN_RELEASE_TAG?.slice(1);

test("generated worker serves exact image bytes without decoding HEAD requests", async (t) => {
  const worker = (await import("../dist/server/index.js")).default;
  const original = await readFile(new URL("public/og-v2.png", root));
  const decode = t.mock.method(globalThis, "atob");
  const request = (path, method = "GET") => worker.fetch(
    new Request(`https://guide.test${path}`, { method }),
  );
  for (const path of ["/apartment.webp", "/manrope.woff2", "/manrope-LICENSE.txt", "/three-LICENSE.txt", "/lumen.svg"]) {
    const response = await request(path, "HEAD");
    assert.equal(response.status, 200);
    assert.equal(response.body, null);
  }
  const head = await request("/og-v2.png", "HEAD");
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(decode.mock.callCount(), 0, "HEAD must not materialize the image");
  for (const path of ["/", "/missing"]) {
    const response = await request(path, "HEAD");
    assert.equal(response.status, path === "/" ? 200 : 404);
  }
  assert.equal(decode.mock.callCount(), 0, "other routes must not decode the image");
  // Preserve the worker's existing behavior for non-HEAD methods as well.
  for (const method of ["GET", "GET", "POST"]) {
    const response = await request("/og-v2.png", method);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), original);
    assert.deepEqual([...response.headers], [...head.headers]);
  }
  assert.equal(head.headers.get("content-type"), "image/png");
  assert.equal(head.headers.get("cache-control"), "public, max-age=86400");
  assert.equal(head.headers.get("x-content-type-options"), "nosniff");
  assert.equal(head.headers.get("x-frame-options"), "DENY");
});

test("setup follows the actual mapping, binding, readiness and retirement controls", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  const paragraph = name => html.slice(html.indexOf('id="' + name + '"')).split("</article>", 1)[0];
  assert.equal(/live (?:coarse |reconstruction )?preview/i.test(html), false);
  const author = paragraph("run-panel-8");
  for (const instruction of ["reference grid", "Add → Shape → Wall", "Bind this light",
    "Fixture mappings", "File → Publish Home"]) assert.ok(author.includes(instruction), instruction);
  const check = paragraph("run-panel-10");
  for (const instruction of ["Show local sight lines", "blocked", "clear", "Review local pause"]) {
    assert.ok(check.includes(instruction), instruction);
  }
  const managed = paragraph("managed-shadow");
  for (const step of ["Selected property light", "HA entity binding ID", "light.hall", "standalone",
    "Workspace → Overview → Check readiness", "Studio → Overview → Automation", "no Workspace menu"]) {
    assert.ok(managed.includes(step), step);
  }
  for (const step of ["30 qualified frames", "three seconds", "after the pass", "pose tracking", "Apply reviewed map",
    "Invite member", "Withdraw invitation", "Remove member", "Retire selection",
    "Delete Fixture + Clear Zone Mappings", "local camera capture", "rejected correction"]) {
    assert.ok(html.includes(step), step);
  }
});

test("builds a complete static Light Engine walkthrough", async () => {
  const [html, css, script, models, threeModule, packageText, appPackageText, edgeEnv, ownerSetup] = await Promise.all([
    readFile(new URL("dist/index.html", root), "utf8"),
    readFile(new URL("dist/styles.css", root), "utf8"),
    readFile(new URL("dist/app.js", root), "utf8"),
    readFile(new URL("dist/models.js", root), "utf8"),
    readFile(new URL("dist/vendor/three.module.min.js", root), "utf8"),
    readFile(new URL("package.json", root), "utf8"),
    readFile(new URL("../package.json", root), "utf8"),
    readFile(new URL("../edge/.env.example", root), "utf8"),
    readFile(new URL("../scripts/setup-owner.mjs", root), "utf8"),
  ]);
  const guideVersion = JSON.parse(packageText).version;
  const appPackage = JSON.parse(appPackageText);
  const packageVersion = appPackage.version;
  assert.equal(guideVersion, packageVersion, "guide version must match Lumen");
  assert.equal(appPackage.bin, undefined);
  assert.equal(appPackage.scripts["owner:setup"], "node scripts/setup-owner.mjs");
  assert.match(ownerSetup, /Owner created and TOTP verified/);
  assert.match(edgeEnv, /LUMEN_CONTROL_PLANE_URL=https:\/\/CHANGE_ME_/);
  assert.match(edgeEnv, /LUMEN_EDGE_HOST=0\.0\.0\.0/);
  assert.match(edgeEnv, /LUMEN_EDGE_TLS_CERT_PATH=\/CHANGE_ME\//);

  assert.match(html, /<title>LumenSight — Light Engine Operator Guide<\/title>/);
  assert.match(
    html,
    /property="og:image" content="https:\/\/lumensight-operator-guide\.sliwakalexis\.chatgpt\.site\/og-v2\.png"/,
  );
  assert.match(
    html,
    new RegExp(`Light Engine <span></span> v${(releaseVersion || packageVersion).replaceAll(".", "\\.")}`),
  );
  assert.match(html, /A world without floors/);
  assert.match(html, /<h1>Operator<br>guide/);
  assert.match(html, /id="run-local"/);
  assert.match(html, /Choose your setup/);
  assert.doesNotMatch(html + script, /\bCLI\b|\bpnpm dev\b|\blumen (?:home|login|editor|edge|lights|cameras|occupancy|status|doctor)\b/i);
  assert.doesNotMatch(html + script, /\bFlutter\b|--dart-define|Home controls|protected stdin|--profile manual/i);
  assert.match(html, /Electron workspace/);
  assert.match(html, /React Native/i);
  assert.match(html, /Mobile mapping/);
  assert.match(html, /pnpm@11\.5\.1/);
  assert.match(html, /docker compose -f server\/docker-compose\.yml up --build -d/);
  for (const action of ["Create owner account", "Finish authenticator enrollment", "Use browser",
      "Create property", "Generate edge code", "empty schema-v3 world at revision 0", "Use shadow mode"]) {
    assert.ok(html.includes(action), action);
  }
  assert.match(html, /trusted HTTPS\/WSS/);
  assert.match(html, /Open property model/);
  assert.match(html, /mobile\/src\/config\.ts/);
  assert.match(html, /lifecycle is <code>draft<\/code>/);
  assert.match(html, /Home creation is intentionally empty/);
  const prep = html.indexOf('test -e edge/.env || (umask 077 &amp;&amp; set -C &amp;&amp; cat edge/.env.example &gt; edge/.env)');
  const start = html.indexOf('docker compose --env-file edge/.env');
  assert.ok(prep > 0 && prep < html.indexOf('Edit <code>edge/.env') && start > html.indexOf('Edit <code>edge/.env'));
  assert.doesNotMatch(html, /cp edge\/\.env\.example edge\/\.env/);
  for (const name of ['Paired phones', 'Revoke access', 'Save diagnostics JSON', 'Issues only',
    'Check calibration', 'Reset local session', 'Finish and upload', 'Discard saved pass',
    'Review checks', 'Compare with defaults', 'Choose another light', 'Reset changes',
    'Re-pick pixel', 'Undo move', 'Last health report', 'Last reported issue', 'Refresh occupancy',
    'Correct count', 'Assigned zones', 'Lights in this zone', 'Zone activity', 'Retry this pass',
    'Create property here', 'Use recovery code', 'Not added', 'Update activity', 'Changes only',
    'Pin check', 'Pinned only', 'Pin to Home', 'Count edits', 'Paste three positions', 'Check final result',
    'Add marker', 'Edit coordinates', 'Undo reset', 'Apply keyframe', 'Insert at playhead', 'Frame path',
    'Ways to clear the view', 'This property only', 'Other sign-ins',
    'Isolate Selection', 'Object → Duplicate', 'Compare timing', 'Clear 0.5s late',
    'Saved mapping passes', 'Discard from phone', 'Cancel and delete pass', 'Show flagged only', 'Needs attention',
    'Pause uploads', 'Resume uploads', 'Mark position A', 'Check controller']) {
    assert.ok(html.includes(name), name);
  }
  assert.match(html, /docker compose --env-file edge\/\.env -f edge\/compose\.yaml/);
  assert.match(html, /pnpm run test:e2e:rollout/);
  assert.match(html, /LUMEN_SIGNING_SECRET/);
  assert.match(html, /S3_SECRET_ACCESS_KEY/);
  assert.match(html, /Desktop-only setup/);
  assert.match(html, /data-run-check="10"/);
  const canonicalRunbook = html.slice(
    html.indexOf('id="run-local"'),
    html.indexOf('id="quickstart"'),
  );
  assert.doesNotMatch(canonicalRunbook, /&lt;home-id&gt;/);
  assert.doesNotMatch(canonicalRunbook, /control\.example\.com|edge\.home\.arpa/);
  assert.match(html, /id="quickstart"/);
  for (const action of ["Release edge", "Connect Home Assistant", "Bind local edge", "Pair a phone",
    "Bind authored camera", "Allow cloud inference", "Disable cloud inference", "Classify fixture", "Assign zones", "Force on",
    "Resume auto", "Resume all", "Force duration", "Wall-switch behavior", "Until rooms are empty",
    "Clear count", "Open property model", "Activate automation", "Use shadow mode"]) {
    assert.ok(html.includes(action), action);
  }
  assert.match(html, /expected_config_revision/);
  assert.match(html, /expires after 30 days/);
  assert.match(html, /\/mobile-sessions/);
  assert.ok(
    [...html.matchAll(/&rarr;/g)].length >= 3,
    "managed architecture arrows must be encoding-safe entities",
  );
  assert.doesNotMatch(
    html,
    new RegExp(String.fromCodePoint(0xe2, 0x2020, 0x2019), "u"),
    "managed architecture must not contain a mojibake arrow",
  );
  assert.match(html, /The controller signs the selection\. The coordinator verifies its signature\./);
  assert.match(html, /Reopen the list if the five-minute selection expires or the controller changes/);
  assert.match(html, /Choose Manage fixture for a light you’ve already added/);
  assert.match(html, /BINARY WS v2/);
  assert.match(html, /id="world-model"/);
  assert.match(html, /id="mobile"/);
  assert.match(html, /id="editor"/);
  assert.match(html, /id="simulation"/);
  assert.match(html, /Install the desktop package/);
  assert.match(html, /MSI/);
  assert.match(html, /PKG/);
  assert.match(html, /DEB .* RPM/);
  assert.match(html, /x64 or ARM64/);
  assert.match(html, /private Node runtime/);
  assert.match(html, /do not need pnpm, CMake, vcpkg, or a compiler/);
  assert.match(html, /Application → Installation diagnostics/);
  assert.match(html, /eight release packages per channel/);
  assert.match(html, /never builds the source tree/);
  assert.match(html, /open LumenSight Editor from your applications menu/);
  assert.match(html, /%ProgramData%\\LumenSight\\UpdateFeed/);
  assert.match(html, /\/Library\/Application Support\/LumenSight\/UpdateFeed/);
  assert.match(html, /\/var\/lib\/lumensight\/update-feed/);
  assert.match(html, /single-update lock/);
  assert.match(html, /Wrong-platform, wrong-architecture/);
  assert.match(html, /path-traversing artifacts are rejected/);
  assert.match(html, /signed\/notarized platform packages/);
  assert.match(html, /Automatic installation is never enabled/);
  assert.match(html, /Import keeps this computer’s permissions for checks and downloads/);
  assert.doesNotMatch(html, /Check local updates|Open update installer|Open (?:MSI )?installer|Download Android installer|Importing or resetting preferences turns off/);
  assert.match(html, /intentionally unsigned/);
  assert.match(html, /Operator guide/);
  assert.match(html, /127\.0\.0\.1/);
  assert.match(html, /Get local link/);
  assert.match(html, /Stop guide/);
  assert.match(html, /avoiding incompatible DLLs from <code>PATH<\/code>/);
  for (const name of ["Check now", "What’s new", "Check for updates", "Stable", "Nightly",
    "at launch and daily", "Show update alerts", "SHA-256", "Save status JSON", "File → Recover draft",
    "Restore defaults", "View update", "Account details", "sign out another device",
    "Change server", "Verify enrollment", "Account → Sign in", "Restart authenticator enrollment",
    "Light study", "Set up this computer", "Reconnect this computer", "Request Shadow", "Local Shadow",
    "Pause locally", "Use this coordinator", "Keep current address", "Apply reviewed map", "Retry upload",
    "SHA256SUMS", "Railway", "three raised points", "Verify a local release", "Download phone source",
    "Active sessions", "Export personal data", "Download installer", "Automatic downloads", "Update and Restart",
    "Later", "Cancel update", "Download update", "Cancel download", "Install update", "Workspace → Settings → Check now", "Updates and alerts", "Replace authenticator",
    "Prepare new authenticator", "Forget local pairing", "Return to Map", "Ctrl Shift S", "Ctrl Shift Z",
    "Review account deletion", "Accept invitation", "Find Object", "Recent layouts", "Open operator guide",
    "Cancel update task", "Download MSI installer", "same shortcut", "Review Latest and Reapply Draft", "Export Local Draft", "Publish Home"]) {
    assert.ok(html.includes(name), name);
  }
  assert.match(html, /Start mapping pass/);
  assert.match(html, /Finish this pass/);
  assert.match(html, /Map → Local pairing → Pair local edge/);
  assert.match(html, /Retry upload/);
  assert.match(html, /FULL-QUALITY FRAMES ARE SAFE ON THIS DEVICE/);
  assert.match(html, /pnpm install --frozen-lockfile/);
  assert.match(html, /pnpm start/);
  assert.match(html, /pnpm android/);
  assert.match(html, /pnpm ios/);
  assert.match(html, /Current scope:/);
  assert.match(html, /Camera pixels, production pairing credentials/);
  assert.match(html, /lumen_editor_native/);
  assert.match(html, /Windows, Linux, and macOS/);
  assert.match(html, /Vulkan 1\.1/);
  assert.match(html, /volk and VMA/);
  assert.match(html, /MoltenVK runtime over Metal/);
  assert.match(html, /portable SDL\/software renderer/);
  assert.doesNotMatch(html, /Direct3D 11|GDI-compatible/);
  assert.match(html, /--graphics-info/);
  assert.match(html, /--smoke-test --renderer=portable\|vulkan/);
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
  assert.match(html, /7 KNIFE/);
  assert.match(html, /8 PATH/);
  assert.match(html, /Program and play a person path/);
  assert.match(html, /mkdir -p work\s*\n\.\/build\/managed\/debug\/lumen_sim scenarios\/05_continuous_space\.sim --trace work\/sheet\.jsonl/);
  assert.match(html, /numbered person keyframes/i);
  assert.match(html, /closer, warmer marks mean slower movement/i);
  assert.match(html, /LIGHT ON.*LIGHT OFF/s);
  assert.match(html, /bottom deterministic timeline/i);
  assert.match(html, /0\.25x.*0\.5x.*1x.*2x.*4x/s);
  assert.match(html, /play, pause, resume, seek, reset, step/i);
  assert.match(html, /fixed 120 Hz virtual steps/);
  assert.match(html, /paths\.lvp/);
  assert.match(html, /Schema v2/);
  assert.match(html, /schema-v1 projects/i);
  assert.match(html, /eight release packages/);
  assert.match(html, /Knife line/);
  assert.match(html, /SHOW ALL HIDDEN/);
  assert.match(html, /original hierarchy/);
  assert.match(html, /translucent references/);
  assert.match(html, /latched camera velocity/);
  assert.match(html, /without stretching the world/);
  assert.match(html, /head, torso, arms, and legs/);
  assert.match(html, /same visibility and light-state pipeline/);
  assert.match(html, /Alt\+LMB/);
  assert.match(html, /EDIT SELECTED/);
  assert.match(html, /never deletes a whole component or surface/);
  assert.match(html, /typed, editable spatial meshes/);
  assert.match(html, /Double LMB/);
  assert.match(html, /Cancel operation \+ undo/);
  assert.match(html, /scenario-editor/);
  assert.match(html, /scenario-path/);
  assert.match(html, /09_person_path_transport\.sim/);
  assert.match(html, /10_person_path_visibility\.sim/);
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
  assert.match(html, /data-editor-view-button="layout"/);
  assert.match(html, /data-editor-view-button="path"/);
  assert.match(html, /data-editor-view-button="runtime"/);
  assert.match(html, /<canvas class="editor-webgl" data-editor-canvas/);
  assert.match(html, /<canvas class="world-webgl" data-world-canvas/);
  assert.match(html, /<canvas class="principle-webgl" data-principle-canvas/);
  assert.match(html, /type="module" src="app\.js"/);
  assert.match(html, /Inspect the selected table and its axes/);
  assert.match(html, /ACTUAL<\/span><b>ON[\s\S]*DESIRED<\/span><b>ON/);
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
  assert.match(html, /Blender-inspired workspace/);
  assert.match(html, /Cutaway requires a single authored floor/);
  assert.match(html, /Timeline → Add sample walk/);
  assert.match(html, /Organize<\/b> to manage collections/);
  assert.match(html, /Scrub without snapping/);
  assert.match(html, /Reset Workspace/);
  assert.match(html, /SHOW FRAMERATE/);
  assert.match(html, /TOP LEFT/);
  assert.match(html, /BOTTOM RIGHT/);
  assert.match(html, /Graphics Options/);
  assert.match(html, /<b>Auto<\/b>, <b>Vulkan<\/b>, or <b>Portable<\/b>/);
  assert.match(html, /GPU Device/);
  assert.match(html, /Low Latency\/Uncapped/);
  assert.match(html, /Frames in Flight/);
  assert.match(html, /50–200% <b>Render Scale<\/b>/);
  assert.match(html, /Off\/2x\/4x\/8x <b>MSAA<\/b>/);
  assert.match(html, /75–200% <b>UI Scale<\/b>/);
  assert.match(html, /Performance, Balanced, and Quality presets/);
  assert.match(html, /<b>Apply<\/b>\/<b>Revert<\/b>/);
  assert.match(html, /CPU\/GPU frame time/);
  assert.match(html, /editor-preferences\.ini/);
  assert.match(html, /camera-relative floats/);
  assert.match(html, /uploads? camera-relative.*only when they change/is);
  assert.match(html, /scenarios\/12_editor_graphics_preferences\.sim/);
  assert.match(html, /presentation settings cannot change the editor world revision/);
  assert.match(html, /deterministic empty schema-v3 snapshot/);
  assert.match(html, /no sample camera, person, light zone, or fixture/i);
  assert.match(html, /does not assume a seeded <code>\/var\/lib\/lumensight\/world<\/code>/);
  assert.match(html, /protected\s+per-home local-edge binding is the authoritative read\/save path/);
  assert.match(html, /cloud snapshot is a read-only fallback/);
  assert.match(html, /cloud_sync=queued/);
  assert.match(html, /409 active_edge_required/);
  assert.match(html, /local creative demo/);
  assert.match(html, /does not run a person model on camera pixels/);
  assert.match(html, /simulator uses synthetic observations/);
  assert.match(html, /pinned RTMO-S pose model after verifying its hash/);
  assert.match(html, /File → Save/);
  assert.match(html, /Open Layout/);
  assert.match(html, /New Default Home/);
  assert.match(html, /New Empty Layout/);
  assert.match(models, /new THREE\.Box3Helper/);
  assert.equal(models.match(/new THREE\.ArrowHelper\(new THREE\.Vector3/g).length, 3);
  assert.match(html, /data-editor-tour-copy/);
  assert.match(html, /LOW TABLE/);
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
  assert.match(css, /\.editor-scene/);
  assert.match(css, /\.scene-chip/);
  assert.match(css, /\.shortcut-filter/);
  assert.match(css, /\.stage-picker/);
  assert.match(css, /\.route-grid/);
  assert.match(css, /\.phone-shell/);
  assert.match(css, /\.mobile-guide > \*, \.mobile-steps \{ min-width: 0; \}/);
  assert.match(css, /\.runbook-shell/);
  assert.match(css, /\.finder/);
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(script, /navigator\.clipboard/);
  assert.match(script, /aria-live/);
  assert.match(script, /ArrowRight/);
  assert.match(script, /candidate\.tabIndex/);
  assert.match(script, /IntersectionObserver/);
  assert.match(script, /renderMobileDemo/);
  assert.match(script, /mobileDemo\.offline/);
  assert.match(script, /Finish this pass/);
  assert.match(script, /activateRunStage/);
  assert.match(script, /lumensight-local-runbook-v2/);
  assert.match(script, /completed\.size/);
  assert.match(script, /activateEditorView/);
  assert.match(script, /editorTourDescriptions/);
  assert.match(models, /import \* as THREE from "\.\/vendor\/three\.module\.min\.js"/);
  assert.match(models, /new THREE\.WebGLRenderer/);
  assert.match(models, /new THREE\.PerspectiveCamera/);
  assert.match(models, /new THREE\.BoxGeometry/);
  assert.match(models, /new THREE\.CameraHelper/);
  assert.match(models, /new THREE\.TubeGeometry/);
  assert.match(models, /createStaticThreeScene/);
  assert.ok(threeModule.length > 300_000, "bundled Three.js module must be present");
  assert.doesNotMatch(html + css + script, /codex-preview|database|<input[^>]+type="password"/);
  assert.doesNotMatch(html, /<form[^>]*action=[^>]*auth|type="password"/i);
});

test("contains only local static assets and no application backend", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  assert.doesNotMatch(html, /https?:\/\/[^"]+\.(?:js|css)(?:["?#])/);
  assert.doesNotMatch(html, /<script[^>]+type="module"[^>]+src="https:/);
  await access(new URL("dist/styles.css", root));
  await access(new URL("dist/app.js", root));
  await access(new URL("dist/vendor/three.module.min.js", root));
  await access(new URL("dist/vendor/three.core.min.js", root));
  await access(new URL("dist/og-v2.png", root));
  await access(new URL("dist/server/index.js", root));
  assert.ok((await stat(new URL("dist/index.html", root))).size > 20_000);
  await assert.rejects(access(new URL("app/chatgpt-auth.ts", root)));
  await assert.rejects(access(new URL("db/schema.ts", root)));
  await assert.rejects(access(new URL("worker/index.ts", root)));
});

test("serves the guide privately and reports its actual address", async () => {
  const occupied = createServer();
  await new Promise((resolve, reject) => {
    occupied.once("error", reject);
    occupied.listen(0, "127.0.0.1", resolve);
  });
  const occupiedAddress = occupied.address();
  assert.equal(typeof occupiedAddress, "object");

  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("scripts/serve.mjs", root))],
    {
      cwd: fileURLToPath(root),
      env: {...process.env, PORT: String(occupiedAddress.port)},
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });

  try {
    const url = await new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error(`guide server did not become ready: ${output}${errors}`)),
        5_000,
      );
      const inspect = () => {
        const match = output.match(
          /LUMEN_GUIDE_READY (http:\/\/127\.0\.0\.1:\d+)/,
        );
        if (!match) return;
        clearTimeout(timeout);
        resolve(match[1]);
      };
      child.stdout.on("data", inspect);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", (code) => {
        if (output.includes("LUMEN_GUIDE_READY ")) return;
        clearTimeout(timeout);
        reject(new Error(`guide server exited early (${code}): ${output}${errors}`));
      });
      inspect();
    });

    assert.match(
      output,
      new RegExp(`LUMEN_GUIDE_PORT_BUSY ${occupiedAddress.port}`),
    );
    assert.notEqual(
      new URL(url).port,
      String(occupiedAddress.port),
      "an occupied preferred port should fall back automatically",
    );
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Light Engine/);
    assert.equal((await fetch(url + "/package.json")).status, 404, "serve only dist by default");
    assert.equal(await (await fetch(url + "/?source=studio")).text(), await readFile(new URL("dist/index.html", root), "utf8"));
    for (const [file, mime] of Object.entries({
      "manrope.woff2": "font/woff2",
      "lumen.svg": "image/svg+xml",
      "apartment.webp": "image/webp",
      "manrope-LICENSE.txt": "text/plain",
      "three-LICENSE.txt": "text/plain",
    })) {
      const response = await fetch(url + "/" + file, {method: "HEAD"});
      assert.equal(response.headers.get("content-type").split(";")[0], mime);
      assert.equal(response.body, null);
    }
    const imageHead = await fetch(url + "/og-v2.png", {method: "HEAD"});
    assert.equal(imageHead.status, 200);
    assert.equal(imageHead.headers.get("content-type"), "image/png");
    assert.equal((await imageHead.arrayBuffer()).byteLength, 0);
    const imageGet = await fetch(url + "/og-v2.png");
    assert.equal(imageGet.headers.get("content-type"), imageHead.headers.get("content-type"));
    assert.deepEqual(Buffer.from(await imageGet.arrayBuffer()), await readFile(new URL("public/og-v2.png", root)));

    const threeModule = await fetch(`${url}/vendor/three.module.min.js`);
    const threeCore = await fetch(`${url}/vendor/three.core.min.js`);
    assert.equal(threeModule.status, 200);
    assert.equal(threeCore.status, 200);
    assert.match(threeModule.headers.get("content-type"), /text\/javascript/);
    assert.match(threeCore.headers.get("content-type"), /text\/javascript/);
  } finally {
    await new Promise((resolve) => occupied.close(resolve));
    if (child.exitCode === null) child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timeout = setTimeout(resolve, 2_000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
  }
});

test("setup routes link to real steps and separate actions from checks", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  const allSteps = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"];
  for (const attribute of ["stage", "panel", "check"]) {
    const steps = [...html.matchAll(new RegExp('data-run-' + attribute + '="(\\d+)"', "g"))];
    assert.deepEqual(steps.map((match) => match[1]), allSteps, attribute);
  }
  const routes = [...html.matchAll(/data-route="(\w+)" data-steps="([\d ]+)"/g)];
  assert.deepEqual(Object.fromEntries(routes.map(([, id, steps]) => [id, steps.split(" ")])), {
    proof: ["1", "2", "3"],
    desktop: ["1", "2", "3", "4", "5", "6", "10"],
    editor: ["1", "2"],
    property: allSteps,
  });
  const commands = [...html.matchAll(/data-copy="([^"]+)"/g)].map(([, command]) => command);
  assert.ok(commands.length > 8);
  for (const command of commands) {
    assert.doesNotMatch(command, /(?:^|\s)(?:lumen |pnpm dev|owner:setup|--token-stdin|--config-stdin|--source-stdin)/i);
  }
  assert.match(html, /Overview → Activate/);
  assert.match(html, /Overview → Request Shadow/);
  const chapters = [...html.matchAll(/<section class="[^"]*\bsection\b[^"]*" id="([^"]+)"/g)];
  assert.equal(chapters.length, 10);
  const library = html.slice(html.indexOf('id="library"'), html.indexOf('id="runbook"'));
  for (const [, id] of chapters) assert.ok(library.includes('href="#' + id + '"'), id);
});

test("the packaged worker serves original local assets with the right types", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  for (const [file, mime] of Object.entries({
    "og-v2.png": "image/png",
    "lumen.svg": "image/svg+xml",
    "apartment.webp": "image/webp",
    "manrope.woff2": "font/woff2",
    "manrope-LICENSE.txt": "text/plain",
    "three-LICENSE.txt": "text/plain",
    "models.js": "text/javascript",
    "guide-state.js": "text/javascript",
    "guide-settings.js": "text/javascript",
    "vendor/three.module.min.js": "text/javascript",
  })) {
    const url = "https://guide.test/" + file;
    const response = await worker.fetch(new Request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type").split(";")[0], mime);
    const bytes = await readFile(new URL("dist/" + file, root));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
    const head = await worker.fetch(new Request(url, { method: "HEAD" }));
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-type"), response.headers.get("content-type"));
    assert.equal(head.body, null);
  }
});

test("guide search accepts the shortcut spelling used on a keyboard", () => {
  const index = [
    {title: "Application", text: "ctrl k and shift drag to select", href: "#quickstart", kind: "Reference"},
    {title: "Keyboard shortcuts", text: "ctrl shift s save as", href: "#commands", kind: "Reference"},
  ];
  for (const query of ["Ctrl+Shift+S", "Ctrl + Shift + S", "⌘⇧S", "Cmd+Shift+S", "Ctrl Shift S"]) {
    assert.equal(searchText(query), "ctrl shift s");
    assert.equal(searchGuide(index, query)[0]?.href, "#commands", query);
    assert.equal(searchGuide(index, query).length, 1, query);
  }
  assert.deepEqual(searchGuide(index, "Ctrl+S"), []);
});

test("each Add and Components preset can be found globally and in the shortcut filter", async () => {
  const page = await readFile(new URL("index.html", root), "utf8");
  const section = page.match(/<article id="keys-presets"[^>]*>(.*?)<\/article>/s)?.[1];
  assert.ok(section);
  const keys = [...section.matchAll(/<kbd>([^<]+)<\/kbd>/g)].map(match => searchText(match[1]));
  const index = [{title: "Preset shortcuts", href: "#keys-presets", kind: "Reference",
    ...searchContent(section.replace(/<[^>]+>/g, " "))}];
  for (let n = 1; n <= 7; n++) {
    const query = "Alt+" + n;
    const pattern = shortcutPattern(searchText(query));
    assert.equal(keys.filter(key => pattern.test(key)).length, n === 7 ? 0 : 1, query);
    assert.equal(searchGuide(index, query)[0]?.href, n === 7 ? undefined : "#keys-presets", query);
  }
});

test("selection function keys find their own mode without matching Shift F10", async () => {
  const page = await readFile(new URL("index.html", root), "utf8");
  const articles = [...page.matchAll(/<article id="(keys-[a-z-]+)" data-topic="([^"]+)">(.*?)<\/article>/gs)];
  const index = articles.map(([, id, title, body]) => ({title, href: "#" + id, kind: "Reference",
    ...searchContent(body.replace(/<[^>]+>/g, " "))}));
  const pairs = articles.flatMap(([, , , body]) =>
    [...body.matchAll(/<kbd>([^<]+)<\/kbd><span>([^<]+)<\/span>/g)]);
  for (const [i, mode] of ["Object", "Vertex", "Edge", "Face"].entries()) {
    const query = "F" + (i + 1);
    assert.deepEqual(searchGuide(index, query).map(entry => entry.href), ["#keys-select"], query);
    const pattern = shortcutPattern(searchText(query));
    assert.ok(pattern, query);
    assert.deepEqual(pairs.filter(([, key]) => pattern.test(searchText(key))).map(([, , action]) => action),
      [mode + " selection"], query);
  }
  assert.deepEqual(searchGuide(index, "F5"), []);
  assert.equal(searchGuide(index, "Shift+F10")[0]?.href, "#keys-snap");
});

test("search keeps punctuation in build requirements and command flags", () => {
  assert.equal(searchText("C++20 --frozen-lockfile"), "c++20 --frozen-lockfile");
  const value = searchContent("Build\n  Run ./build/lumen_sim --trace out.jsonl .", "Build");
  assert.equal(value.source, "Run ./build/lumen_sim --trace out.jsonl.");
  assert.equal(value.text, "build run ./build/lumen_sim --trace out.jsonl.");
});

test("reference topics and tabs have unique bookmarkable destinations in both builds", async () => {
  for (const file of ["index.html", "standalone.html"]) {
    const html = await readFile(new URL("dist/" + file, root), "utf8");
    const header = html.slice(html.indexOf("<body>"), html.indexOf("<main "));
    assert.match(header, /<button [^>]*data-saved aria-label="Saved instructions" aria-haspopup="dialog"/);
    assert.match(header, /<dialog [^>]*aria-labelledby="saved-title">/);
    assert.match(header, /<button [^>]*data-save-current>Save<\/button>/);
    assert.match(header, /<nav aria-label="Saved links"/);
    assert.match(header, /<a [^>]*data-last-step hidden>/);
    const main = html.slice(html.indexOf("<main "), html.indexOf("</main>"));
    assert.match(main, /<a [^>]*data-last-step hidden>/);
    assert.match(main, /<a data-first-unchecked hidden>/);
    assert.match(main, /<button [^>]*data-save-step aria-pressed="false">Save step<\/button>/);
    const ids = [...main.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
    assert.equal(new Set(ids).size, ids.length);
    const targets = [...main.matchAll(/<[^>]+ data-(?:topic|scenario|editor-view-button)\b[^>]*>/g)]
      .map(([tag]) => tag.match(/\bid="([a-z][a-z0-9-]*)"/)?.[1]);
    assert.ok(targets.every(Boolean));
    for (const id of ["editor-files", "mobile-uploads", "managed-account", "keys-file", "editor-view-runtime",
      "scenario-tab-path", "managed-lights"]) assert.ok(targets.includes(id), id);
    for (const [tag] of main.matchAll(/<details\b[^>]*>/g)) assert.match(tag, /data-topic\b/);
    assert.match(main, /href="#scenario-tab-path" aria-label="Simulate a person path"/);
    assert.match(main, /data-copy aria-label="Copy short scenario"/);
    assert.match(main, /data-download-example download="lumensight-sheet\.sim"/);
    assert.match(main, /id="example-command">\.\/build\/managed\/debug\/lumen_sim lumensight-sheet\.sim</);
  }
});

test("every runnable example can be found by source, trace or distinctive code before its tab opens", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  const samples = [...html.matchAll(/<template id="scenario-(\w+)" data-source="([^"]+)"[^>]*><code>([\s\S]*?)<\/code><\/template>/g)];
  const index = samples.map(([, id, file, code]) => {
    const tab = html.match(new RegExp('<button id="([^"]+)"[^>]+data-scenario="' + id + '">([^<]+)</button>'));
    assert.ok(tab, id);
    const example = scenarioExample(id, file, code, {title: tab[2], description: ""});
    assert.equal(example.command, "mkdir -p work\n./build/managed/debug/lumen_sim scenarios/" + file + " --trace work/" + id + ".jsonl");
    assert.equal(example.filename, "lumensight-" + id + ".sim");
    assert.equal(example.exampleCommand, "./build/managed/debug/lumen_sim " + example.filename);
    assert.equal(decodeURIComponent(example.download.split(",")[1]), code + "\n");
    return {href: "#" + tab[1], title: tab[2], kind: "Simulation", topic: true, ...example.search};
  });
  assert.equal(index.length, 6);
  const needles = {sheet: "thin_sheet", patch: "undo_patch", door: "corridors=0", mirror: "actor=ghost",
    editor: "editor_knife", path: "playback_rate=2x"};
  for (const [, id, file] of samples) {
    for (const word of [file, "lumensight-" + id + ".sim", "work/" + id + ".jsonl", needles[id]]) {
      const matches = searchGuide(index, word);
      assert.deepEqual(matches.map(entry => entry.href), ["#scenario-tab-" + id], word);
      assert.ok(matches[0].preview.includes(word), matches[0].preview);
    }
  }
  assert.deepEqual(searchGuide(index, "actor=ghost corridors=0"), []);
});

test("the chapter menu stays compact and search finds instructions within a chapter", () => {
  const index = [
    {title: "Mobile mapping", text: "phone", href: "#mobile", kind: "Reference"},
    {title: "Finish or resume", text: "pause uploads before leaving", href: "#mobile-uploads",
      kind: "Mobile mapping", topic: true},
    {title: "Review saved passes", text: "discard from phone", href: "#mobile-passes",
      kind: "Mobile mapping", topic: true},
  ];
  const links = query => searchGuide(index, query).map(entry => entry.href);
  assert.deepEqual(links("  "), ["#mobile"]);
  assert.deepEqual(links("mobile"), ["#mobile"]);
  assert.deepEqual(links("mobile pause uploads"), ["#mobile-uploads"]);
  assert.deepEqual(links("mobile saved passes"), ["#mobile-passes"]);
  assert.deepEqual(links("discard uploads"), []);
});

test("an exact shortcut or phrase outranks scattered words and shows the relevant instruction", () => {
  const instruction = "Ctrl Shift S Save As / Export Local Draft";
  const source = "Other file commands. ".repeat(16) + instruction + ". " + "More commands. ".repeat(20);
  const index = [
    {title: "Select and reshape", text: "ctrl lmb or shift drag", href: "#editor-select", kind: "Spatial editor"},
    {title: "File shortcuts", text: searchText(source), source, href: "#keys-file", kind: "Keyboard shortcuts"},
  ];
  for (const query of ["Cmd+Shift+S", "⌘⇧S", "ctrl shift s", "export local draft"]) {
    const first = searchGuide(index, query)[0];
    assert.equal(first.href, "#keys-file", query);
    assert.ok(first.preview.includes(instruction), first.preview);
    assert.ok(first.preview.length <= 150);
    assert.match(first.preview, /^… (?:Other|file|commands\.|Ctrl) /);
    assert.match(first.preview, / (?:More|commands\.) …$/);
  }
});

test("setup previews come from the linked route only", () => {
  const index = [{title: "Start the backend", kind: "Step 04", variants: [
    {route: "desktop", text: "private stack", source: "Private stack", href: "#setup-desktop-4", name: "Local desktop"},
    {route: "property", text: "railway", source: "Railway", href: "#setup-property-4", name: "Full property"},
  ]}];
  assert.equal(searchGuide(index, "backend", "desktop")[0].preview, "Private stack");
  assert.equal(searchGuide(index, "Railway", "desktop")[0].preview, "Railway");
});

test("step search stays on the current setup only when the matching instructions are visible", () => {
  const index = [
    {title: "Installation", text: "guide coordinator", href: "#quickstart", kind: "Reference"},
    {title: "Start the backend", kind: "Step 04", variants: [
      {route: "desktop", text: "coordinator private stack", href: "#setup-desktop-4", name: "Local desktop"},
      {route: "property", text: "coordinator s3_secret_access_key", href: "#setup-property-4", name: "Full property"},
    ]},
  ];
  const links = (query, route) => searchGuide(index, query, route).map(entry => entry.href);
  assert.deepEqual(links("  ", "desktop"), ["#quickstart"]);
  assert.deepEqual(links("backend", "desktop"), ["#setup-desktop-4"]);
  assert.deepEqual(links("backend", "editor"), ["#setup-property-4"]);
  assert.deepEqual(links("S3_SECRET_ACCESS_KEY", "desktop"), ["#setup-property-4"]);
  assert.deepEqual(links("  STACK   backend  ", "property"), ["#setup-desktop-4"]);
  assert.deepEqual(links("stack s3_secret_access_key", "property"), []);
  assert.deepEqual(links("coordinator", "desktop"), ["#quickstart", "#setup-desktop-4"]);
  assert.equal(searchGuide(index, "stack", "property")[0].kind, "Step 04 · Local desktop");
});

test("guide backups round-trip across every route and reject incompatible progress", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  const routes = [...html.matchAll(/data-route="(\w+)" data-steps="([\d ]+)"/g)]
    .map(([, id, steps]) => ({id, steps: steps.split(" ")}));
  const data = {format: archiveFormat, route: "editor", preferences: {channel: "nightly", automatic: true, alerts: false},
    progress: Object.fromEntries(routes.map(r => [r.id, r.steps]))};
  assert.equal(routes.length, 4);
  assert.deepEqual(parseArchive(JSON.stringify(data), routes), data);
  for (const bad of [null, {}, {...data, route: "other"}, {...data, format: "future"}, {...data, preferences: {alerts: 1}},
    {...data, progress: {...data.progress, proof: ["8"]}}, {...data, progress: {...data.progress, editor: ["1", "1"]}}]) {
    assert.throws(() => parseArchive(JSON.stringify(bad), routes), /unchanged/);
  }
});

test("setup links keep the last viewed step independent of unchecked, skipped and finished steps", () => {
  const route = {id: "desktop", steps: ["1", "2", "6", "10"], completed: new Set()};
  const last = {route: "desktop", step: "6"};
  assert.deepEqual(setupLinks(route, last), {card: "#setup-desktop-1", firstUnchecked: "#setup-desktop-1",
    resume: undefined, lastViewed: "#setup-desktop-6"});
  route.completed.add("1").add("6");
  assert.deepEqual(setupLinks(route, last), {card: "#setup-desktop-2", firstUnchecked: "#setup-desktop-2",
    resume: "#setup-desktop-2", lastViewed: "#setup-desktop-6"});
  assert.deepEqual(setupLinks(route, {route: "property", step: "6"}), {card: "#setup-desktop-2",
    firstUnchecked: "#setup-desktop-2", resume: undefined, lastViewed: undefined});
  route.completed.add("2");
  assert.equal(setupLinks(route, last).resume, "#setup-desktop-10");
  route.completed.add("10");
  assert.deepEqual(setupLinks(route, last), {card: "#setup-desktop-1", firstUnchecked: undefined,
    resume: undefined, lastViewed: "#setup-desktop-6"});
  route.completed.delete("6");
  const reopened = setupLinks(route, last);
  assert.equal(reopened.resume, reopened.lastViewed);
  assert.equal(setupLinks(route, {route: "desktop", step: ""}).lastViewed, undefined);
});

test("saved instructions keep both versions of a step and exclude moving setup links", () => {
  const desktop = {route: "desktop", name: "Local desktop", href: "#setup-desktop-5"};
  const property = {route: "property", name: "Full property", href: "#setup-property-5"};
  const index = [
    {title: "Overview", kind: "Guide", href: "#top"},
    {title: "Local desktop", kind: "Setup", href: desktop.href},
    {title: "Managed homes", kind: "Reference", href: "#managed", chapter: true},
    {title: "Fixed cameras", kind: "Managed homes", href: "#managed-cameras", topic: true},
    {title: "Create the Owner", kind: "Step 05", variants: [desktop, property]},
  ];
  const destinations = guideDestinations(index);
  assert.deepEqual([...destinations.keys()], ["#managed", "#managed-cameras", desktop.href, property.href]);
  index[1].href = "#setup-desktop-6";
  assert.equal(destinations.get(desktop.href).kind, "Step 05 · Local desktop");
  assert.equal(destinations.get(property.href).kind, "Step 05 · Full property");
  assert.equal(destinations.get(desktop.href).title, "Create the Owner");
  assert.ok(!destinations.has("#setup-desktop-6"));
});

test("troubleshooting follows the exact step, including shared and nonconsecutive steps", () => {
  const steps = ["#setup-desktop-1", "#setup-desktop-10", "#setup-property-10"];
  const variants = steps.map(href => ({href, name: href.split("-")[1]}));
  const local = {title: "Port in use", topic: true, href: "#local", helpFor: steps.slice(0, 2)};
  const managed = {title: "Activation blocked", topic: true, href: "#activation", helpFor: steps.slice(2)};
  const index = [{title: "Check tools", kind: "Step 01", variants: variants.slice(0, 1)},
    {title: "Review", kind: "Step 10", variants: variants.slice(1)}, local, managed];
  const places = guideDestinations(index);
  assert.deepEqual(places.get(steps[0]).help, [local]);
  assert.deepEqual(places.get(steps[1]).help, [local]);
  assert.deepEqual(places.get(steps[2]).help, [managed]);
  assert.equal(places.get(managed.href), managed);
  assert.equal(places.has("#setup-property-1"), false);
});

test("every setup step has a searchable, offline troubleshooting topic in both builds", async () => {
  for (const file of ["index.html", "standalone.html"]) {
    const html = await readFile(new URL("dist/" + file, root), "utf8");
    const steps = [...html.matchAll(/data-route="(\w+)" data-steps="([\d ]+)"/g)]
      .flatMap(([, id, stages]) => stages.split(" ").map(stage => "#setup-" + id + "-" + stage));
    const topics = [...html.matchAll(/<details id="([^"]+)" data-topic data-help-for="([^"]+)">\s*<summary>([^<]+)<\/summary>([\s\S]*?)<\/details>/g)]
      .map(([, id, links, title, body]) => {
        assert.match(body, /<p>.+<\/p>/, id);
        assert.doesNotMatch(body, /href="(?!#)/, id);
        for (const [, target] of body.matchAll(/href="#([^"]+)"/g)) {
          assert.ok(html.includes('id="' + target + '"'), id + " links to " + target);
        }
        return {href: "#" + id, title, kind: "Operations", topic: true, helpFor: links.split(" "),
          ...searchContent(body.replace(/<[^>]+>/g, " "))};
      });
    assert.deepEqual(new Set(topics.flatMap(topic => topic.helpFor)), new Set(steps), file);
    const places = guideDestinations([...topics, {variants: steps.map(href => ({href}))}]);
    const help = step => places.get("#setup-" + step).help.map(topic => topic.href);
    assert.ok(help("desktop-4").includes("#help-port"));
    assert.ok(!help("property-4").includes("#help-port"));
    assert.ok(help("property-4").includes("#help-origin"));
    assert.ok(!help("desktop-4").includes("#help-origin"));
    assert.ok(!help("proof-2").includes("#help-launch"));
    assert.ok(help("editor-2").includes("#help-launch"));
    assert.ok(help("property-10").includes("#help-activation"));
    assert.ok(!help("desktop-10").includes("#help-activation"));
    for (const [query, href] of [["studio won't open", "#help-launch"], ["controller can't reach", "#help-origin"],
      ["port 8787", "#help-port"], ["upload stuck", "#help-upload"],
      ["eye height", "#help-calibration"], ["activation blocked", "#help-activation"]]) {
      assert.equal(searchGuide(topics, query)[0]?.href, href, query);
    }
  }
});

test("typed apostrophes find the matching passage without changing its typography", () => {
  const instruction = "The controller can’t reach the coordinator.";
  const topic = {title: "Check the connection", href: "#connection",
    ...searchContent("Inspect the network. ".repeat(16) + instruction + " Check the address. ".repeat(10))};
  for (const query of ["can't reach", "can’t reach"]) {
    const [hit] = searchGuide([topic], query);
    assert.equal(hit?.href, topic.href);
    assert.ok(hit.preview.includes(instruction), hit.preview);
  }
});

test("progress preserves the exact setup step and known saved instructions without importing personal text", () => {
  const routes = [{id: "desktop", steps: ["1", "2", "5"]}, {id: "property", steps: ["1", "5", "7"]}];
  const destinations = new Set(["#setup-desktop-5", "#setup-property-5", "#mobile", "#mobile-uploads",
    "#editor-view-runtime", "#scenario-tab-mirror"]);
  const data = {format: archiveFormat, route: "desktop", step: "5", saved: [...destinations],
    preferences: {channel: "stable", automatic: false, alerts: true}, progress: {desktop: ["1"], property: []}};
  const parse = changes => parseArchive(JSON.stringify({...data, ...changes}), routes, destinations);
  assert.deepEqual(parse({query: "private search", note: "private note"}), data);
  assert.deepEqual(parse({route: "", step: "", saved: []}), {...data, route: "", step: "", saved: []});
  for (const bad of [{route: ""}, {step: "7"}, {step: 5}, {step: ["5"]}, {step: null},
    {saved: ["#setup-desktop-7"]}, {saved: ["#mobile", "#mobile"]}, {saved: ["#mobile?code=secret"]},
    {saved: ["https://example.org"]}, {saved: ["javascript:alert(1)"]}, {saved: ["__proto__"]},
    {saved: [["#mobile"]]}, {saved: [{href: "#mobile"}]}, {saved: null}, {saved: "#mobile"}]) {
    assert.throws(() => parse(bad), /unchanged/, JSON.stringify(bad));
  }
});

test("undo restores only replaced links and always keeps this browser's update permission", () => {
  const current = {route: "desktop", step: "2", saved: ["#setup-desktop-2"], progress: {desktop: ["2"]},
    preferences: {channel: "stable", alerts: true, automatic: false}};
  const incoming = {route: "desktop", progress: {desktop: []},
    preferences: {channel: "nightly", alerts: false, automatic: true}};
  const cleared = replaceProgress(current, incoming);
  assert.deepEqual(cleared.next.saved, current.saved);
  assert.equal(cleared.next.preferences.automatic, false);
  const newLinks = ["#setup-desktop-2", "#managed-cameras"];
  const undo = replaceProgress({...cleared.next, saved: newLinks}, cleared.previous);
  assert.deepEqual(undo.next, {...current, saved: newLinks});
  const imported = replaceProgress(current, {...incoming, saved: []});
  assert.deepEqual(imported.next.saved, []);
  assert.deepEqual(replaceProgress(imported.next, imported.previous).next, current);
  assert.equal(replaceProgress(incoming, current).next.preferences.automatic, true);
});

function settingsTab(t, initial) {
  const key = "lumensight-guide-profile-v1";
  const controls = new Map();
  const control = selector => {
    if (!controls.has(selector)) controls.set(selector, {removeAttribute() {}});
    return controls.get(selector);
  };
  control('meta[name="guide-version"]').content = "0.9.0";
  control(".storage-warning").hidden = true;
  const document = {querySelector: control, querySelectorAll: () => []};
  const window = new EventTarget();
  const storage = {
    raw: JSON.stringify(initial), full: false,
    getItem(name) { return name === key ? this.raw : null; },
    setItem(name, value) {
      if (this.full) throw new Error("Quota exceeded");
      if (name === key) this.raw = value;
    },
    receive(value) {
      this.raw = value === null ? null : JSON.stringify(value);
      window.dispatchEvent(Object.assign(new Event("storage"), {key, newValue: this.raw}));
    },
  };
  for (const [name, value] of Object.entries({document, window, localStorage: storage})) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, {configurable: true, value});
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
  const route = {id: "desktop", steps: ["1", "2"], completed: new Set()};
  const progress = {
    destinations: new Set(["#mobile", "#setup-desktop-1"]),
    route: "", step: "", saved: [],
    snapshot() { return {route: this.route, step: this.step, saved: this.saved}; },
    restore({route, step, saved}) { Object.assign(this, {route, step, saved}); },
  };
  const {save} = mountSettings([route], progress);
  return {storage, progress, route, save, control};
}

const profile = {
  archive: {format: archiveFormat, route: "desktop", step: "2", progress: {desktop: ["1"]}, saved: ["#mobile"],
    preferences: {channel: "nightly", alerts: false, automatic: false}},
  answered: true, dismissed: "0.9.0",
};

test("a retired undo destination cannot reset the current profile when a setup link saves", t => {
  const previous = {...profile.archive, saved: ["#retired"]};
  const {storage, progress, save, control} = settingsTab(t, {...profile, previous});
  assert.equal(control("[data-undo]").hidden, true);
  assert.equal(control(".guide-notice").hidden, true);
  progress.step = "1";
  save();
  assert.deepEqual(JSON.parse(storage.raw), {...profile, archive: {...profile.archive, step: "1"}});
  storage.receive({...profile, previous: {...profile.archive, saved: []}});
  assert.equal(control("[data-undo]").hidden, false);
  control("[data-undo]").onclick();
  assert.deepEqual(progress.saved, []);
});

test("retired undo entries neither revoke nor grant permission for automatic checks", () => {
  const routes = [{id: "desktop", steps: ["1", "2"]}];
  const destinations = new Set(["#mobile"]);
  const archive = {...profile.archive, preferences: {...profile.archive.preferences, automatic: true}};
  const previous = {...archive, saved: ["#retired"]};
  for (const answered of [true, false]) {
    const restored = parseProfile(JSON.stringify({archive, previous, answered}), routes, destinations);
    assert.equal(restored.archive.preferences.automatic, answered);
    assert.equal(restored.previous, undefined);
  }
});

test("opening a setup cannot overwrite an unreadable current profile", t => {
  const invalid = {...profile, archive: {...profile.archive, saved: ["#retired"]}};
  const {storage, progress, save, control} = settingsTab(t, invalid);
  progress.step = "1";
  save();
  assert.equal(control(".storage-warning").hidden, false);
  assert.deepEqual(JSON.parse(storage.raw), invalid);
});

test("a failed save stays exportable when another tab writes or clears the profile", t => {
  const {storage, progress, route, save, control} = settingsTab(t, profile);
  storage.full = true;
  progress.saved.push("#setup-desktop-1");
  save();
  assert.equal(control(".storage-warning").hidden, false);
  const other = {...profile, archive: {...profile.archive, progress: {desktop: []}}};
  storage.receive(other);
  assert.deepEqual(progress.snapshot().saved, ["#mobile", "#setup-desktop-1"]);
  assert.deepEqual([...route.completed], ["1"]);
  storage.full = false;
  progress.step = "1";
  save();
  assert.deepEqual(JSON.parse(storage.raw), other);
  storage.receive(null);
  save();
  assert.equal(storage.raw, null);
  assert.deepEqual(progress.saved, ["#mobile", "#setup-desktop-1"]);
  assert.equal(control(".storage-warning").hidden, false);
});

test("a save cannot overwrite another tab before its storage notification arrives", t => {
  const {storage, progress, save, control} = settingsTab(t, profile);
  const other = {...profile, archive: {...profile.archive, progress: {desktop: []}}};
  storage.raw = JSON.stringify(other);
  progress.step = "1";
  save();
  assert.deepEqual(JSON.parse(storage.raw), other);
  storage.receive(other);
  assert.equal(progress.step, "1");
  assert.equal(control(".storage-warning").hidden, false);
});

test("a retry against unchanged storage succeeds and clean tabs still follow updates and clears", t => {
  const {storage, progress, route, save, control} = settingsTab(t, profile);
  storage.full = true;
  progress.saved = [];
  save();
  storage.full = false;
  save();
  assert.deepEqual(JSON.parse(storage.raw).archive.saved, []);
  assert.equal(control(".storage-warning").hidden, true);
  storage.receive(profile);
  assert.deepEqual(progress.saved, ["#mobile"]);
  storage.receive(null);
  assert.deepEqual(progress.snapshot(), {route: "", step: "", saved: []});
  assert.equal(route.completed.size, 0);
  assert.equal(control(".guide-notice").hidden, false);
});

test("offline guide bundles its modules and uses the exact release version", async () => {
  const page = await readFile(new URL("dist/standalone.html", root), "utf8");
  const version = releaseVersion || JSON.parse(await readFile(new URL("package.json", root))).version;
  assert.ok(page.includes('<meta name="guide-version" content="' + version + '">'));
  for (const file of ["public/manrope-LICENSE.txt", "node_modules/three/LICENSE"]) {
    assert.ok(page.includes(await readFile(new URL(file, root), "utf8")), file);
  }
  const {imports} = JSON.parse(page.match(/<script type="importmap">(.+?)<\/script>/)[1]);
  for (const name of ["guide-state", "guide-settings", "lumen-models", "lumen-three", "lumen-three-core"]) {
    assert.ok(imports[name].startsWith("data:text/javascript;base64,"));
  }
  assert.doesNotMatch(page, /<script[^>]+src=|<link rel="stylesheet"|src="(?!data:)/);
});

test("guide release selection protects progress, constructs exact links and switches back to Stable", () => {
  const stable = "0.9.0";
  const first = "0.9.0-nightly.202612180815.1";
  const latest = "0.9.0-nightly.202612200815.1";
  const make = version => ({draft: false, prerelease: version !== stable, tag_name: "v" + version,
    target_commitish: "a".repeat(40), body: "<!-- lumensight-guide-data 1 -->\n\n## Changes\n\nNew features",
    assets: [{name: "LumenSight-" + version + "-guide.html", state: "uploaded", size: 123,
      digest: "sha256:" + "a".repeat(64), browser_download_url: "https://untrusted.invalid"}]});
  const options = [make(first), make(latest), {...make(latest), tag_name: "v9.0.0-nightly.202612200815.1", draft: true}];
  const offer = selectRelease(options, parseBuild(stable), "nightly");
  assert.equal(offer.version, latest);
  assert.equal(offer.notes, "New features");
  assert.equal(offer.sha256, "a".repeat(64));
  assert.equal(offer.href, "https://github.com/AlexisSliwak/Lumen-Sight/releases/download/v" + latest + "/LumenSight-" + latest + "-guide.html");
  assert.equal(selectRelease(options, parseBuild(latest), "nightly"), null);
  assert.equal(selectRelease(make(stable), parseBuild(latest), "stable").version, stable);
  assert.throws(() => selectRelease({...make(stable), body: "unknown"}, parseBuild(first), "stable"), /support/);
  const release = make(stable);
  const original = release.assets[0];
  for (const changes of [
    {assets: []}, {assets: [original, original]}, {target_commitish: [release.target_commitish]},
    {assets: [{...original, digest: [original.digest]}]}, {assets: [{...original, digest: "sha256:short"}]},
    {assets: [{...original, size: 0}]}, {assets: [{...original, state: "pending"}]},
  ]) {
    assert.throws(() => selectRelease({...release, ...changes}, parseBuild(first), "stable"), /missing/);
  }
  assert.throws(() => selectRelease([{...make(first), tag_name: "v" + first + "/evil"}], parseBuild(stable), "nightly"), /published/);
});
