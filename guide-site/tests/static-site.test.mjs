import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

test("generated worker serves exact image bytes without decoding HEAD requests", async (t) => {
  const worker = (await import("../dist/server/index.js")).default;
  const original = await readFile(new URL("public/og-v2.png", root));
  const decode = t.mock.method(globalThis, "atob");
  const request = (path, method = "GET") => worker.fetch(
    new Request(`https://guide.test${path}`, { method }),
  );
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

test("builds a complete static Light Engine walkthrough", async () => {
  const [html, css, script, threeModule, packageText, appPackageText, edgeEnv, ownerSetup] = await Promise.all([
    readFile(new URL("dist/index.html", root), "utf8"),
    readFile(new URL("dist/styles.css", root), "utf8"),
    readFile(new URL("dist/app.js", root), "utf8"),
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
  assert.equal(appPackage.scripts["owner:setup"], "node scripts/setup-owner.mjs");
  assert.match(edgeEnv, /LUMEN_CONTROL_PLANE_URL=https:\/\/CHANGE_ME_/);
  assert.match(edgeEnv, /LUMEN_EDGE_HOST=0\.0\.0\.0/);
  assert.match(edgeEnv, /LUMEN_EDGE_TLS_CERT_PATH=\/CHANGE_ME\//);
  assert.match(ownerSetup, /Owner created and TOTP verified/);

  assert.match(html, /<title>Light Engine — Complete Local Runbook<\/title>/);
  assert.match(
    html,
    /property="og:image" content="https:\/\/lumensight-operator-guide\.sliwakalexis\.chatgpt\.site\/og-v2\.png"/,
  );
  assert.match(
    html,
    new RegExp(`SPATIAL TWIN / v${packageVersion.replaceAll(".", "\\.")}`),
  );
  assert.match(html, /A world without floors/);
  assert.match(html, /Build it\. Scan it\.<br><em>Simulate everything\.<\/em>/);
  assert.match(html, /id="run-local"/);
  assert.match(html, /Ten explicit gates/);
  assert.match(html, /Open LumenSight Editor from your applications menu/);
  assert.doesNotMatch(html, /pnpm dev --|<code>lumen (?:login|homes|edge|lights|cameras|editor|doctor)/);

  assert.match(html, /pnpm@11\.5\.1/);
  assert.match(html, /docker compose -f server\/docker-compose\.yml up --build -d/);
  for (const step of ["Change server", "Create owner account", "Verify enrollment", "Account → Sign in", "Create property", "Generate edge code"]) {
    assert.ok(html.includes(step), step);
  }

  assert.match(html, /lifecycle is <code>draft<\/code>/);
  assert.match(html, /Use shadow mode/);
  assert.match(html, /trusted HTTPS\/WSS/);
  assert.match(html, /Open property model/);
  assert.match(html, /mobile\/src\/config\.ts/);
  assert.match(html, /docker compose --env-file edge\/\.env -f edge\/compose\.yaml/);
  assert.match(html, /pnpm run test:e2e:rollout/);
  assert.match(html, /LUMEN_SIGNING_SECRET/);
  assert.match(html, /S3_SECRET_ACCESS_KEY/);
  assert.match(html, /Desktop-only route/);
  assert.match(html, /data-run-check="10"/);
  const canonicalRunbook = html.slice(
    html.indexOf('id="run-local"'),
    html.indexOf('id="quickstart"'),
  );
  assert.doesNotMatch(canonicalRunbook, /&lt;home-id&gt;/);
  assert.doesNotMatch(canonicalRunbook, /control\.example\.com|edge\.home\.arpa/);
  assert.match(html, /id="quickstart"/);
  assert.match(html, /Home creation is intentionally empty/);
  for (const action of ["Release edge", "Bind local edge", "Connect Home Assistant", "Activate automation", "Use shadow mode", "Allow cloud inference"]) {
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
  assert.match(html, /short-lived edge signature is verified/);
  assert.match(html, /BINARY WS v2/);
  assert.match(html, /id="world-model"/);
  assert.match(html, /id="mobile"/);
  assert.match(html, /id="editor"/);
  assert.match(html, /id="simulation"/);
  assert.match(html, /From installer/);
  assert.match(html, /MSI/);
  assert.match(html, /PKG/);
  assert.match(html, /DEB\/RPM/);
  assert.match(html, /x64 or ARM64/);
  assert.match(html, /private Node runtime/);
  assert.match(html, /do not need pnpm, CMake, vcpkg, or a compiler/);
  for (const action of ["Installation diagnostics", "Open operator guide", "Stop guide", "Check for updates", "Open update installer"]) {
    assert.ok(html.includes(action), action);
  }
  assert.match(html, /127\.0\.0\.1/);
  assert.match(html, /never builds the source tree/);

  assert.match(html, /avoiding incompatible DLLs from <code>PATH<\/code>/);
  assert.match(html, /%ProgramData%\\LumenSight\\UpdateFeed/);
  assert.match(html, /\/Library\/Application Support\/LumenSight\/UpdateFeed/);
  assert.match(html, /\/var\/lib\/lumensight\/update-feed/);
  assert.match(html, /single-update lock/);
  assert.match(html, /SHA-256/);
  assert.match(html, /Wrong-platform, wrong-architecture/);
  assert.match(html, /path-traversing artifacts are rejected/);
  assert.match(html, /signed\/notarized platform packages/);
  assert.match(html, /intentionally unsigned/);
  assert.match(html, /START WALKTHROUGH/);
  assert.match(html, /Finish this pass/);
  for (const step of [
    "Light study", "Set up this computer", "Reconnect this computer", "Request Shadow",
    "Pause locally", "Use this coordinator", "Keep current address", "Apply reviewed map", "Retry upload",
    "SHA256SUMS", "Nightly", "Railway", "three raised points",
    "Verify a local release", "Download phone source", "Active sessions", "Export personal data",
    "What’s new", "Download installer", "Automatic downloads", "Open installer", "Later",
    "Cancel update", "Download Android installer", "Check local updates", "Restart authenticator enrollment",
    "Replace authenticator", "Prepare new authenticator",
    "Paired phones", "Revoke access", "Forget local pairing", "Return to Map", "Ctrl Shift S", "Ctrl Shift Z",
    "Review account deletion", "Accept invitation", "Find Object", "Recent layouts", "Recover draft",
  ]) {
    assert.ok(html.includes(step), step);
  }
  assert.doesNotMatch(canonicalRunbook, /set the control-plane origin in|cp edge\/\.env\.example/);
  assert.match(html, /FULL-QUALITY FRAMES ARE SAFE ON THIS DEVICE/);
  assert.match(html, /pnpm install --frozen-lockfile/);
  assert.match(html, /pnpm start/);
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
  assert.match(html, /\.\/build\/managed\/debug\/lumen_sim\.exe/);
  assert.match(html, /numbered person keyframes/i);
  assert.match(html, /closer, warmer marks mean slower movement/i);
  assert.match(html, /LIGHT ON.*LIGHT OFF/s);
  assert.match(html, /bottom deterministic timeline/i);
  assert.match(html, /0\.25x.*0\.5x.*1x.*2x.*4x/s);
  assert.match(html, /play, pause, resume, seek, reset, and select/i);
  assert.match(html, /Drag <b>Playhead<\/b> to seek to a time/);
  assert.doesNotMatch(html, /Step one virtual frame|jump between keyframes|Previous keyframe|Next keyframe/);
  assert.match(html, /fixed 120 Hz virtual steps/);
  assert.match(html, /paths\.lvp/);
  assert.match(html, /Schema v2/);
  assert.match(html, /schema-v1 projects/i);
  assert.match(html, /8<\/strong><span>Studio installers per channel/);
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
  assert.match(html, /Shape one selected object in a coherent room/);
  assert.match(html, /ACTUAL ON · DESIRED ON/);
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
  assert.match(html, /no production person detector is installed/);
  assert.match(html, /image-to-light bridge is complete/);
  assert.match(html, /File → Save/);
  assert.match(html, /Open Layout/);
  assert.match(html, /New Default Home/);
  assert.match(html, /data-axis="X"/);
  assert.match(html, /data-axis="Y"/);
  assert.match(html, /data-axis="Z"/);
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
  assert.match(css, /\.transform-gizmo/);
  assert.match(css, /\.selection-vertex/);
  assert.match(css, /\.snap-readout/);
  assert.match(css, /\.person-path/);
  assert.match(css, /\.timeline/);
  assert.match(css, /\.phone-shell/);
  assert.match(css, /\.mobile-guide > \*, \.mobile-steps \{ min-width: 0; \}/);
  assert.match(css, /\.runbook-shell/);
  assert.match(css, /\.stack-map/);
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(script, /navigator\.clipboard/);
  assert.match(script, /aria-live/);
  assert.match(script, /ArrowRight/);
  assert.match(script, /candidate\.tabIndex/);
  assert.match(script, /IntersectionObserver/);
  assert.match(script, /renderMobileDemo/);
  assert.match(script, /mobileDemo\.offline/);
  assert.match(script, /FINISH THIS PASS/);
  assert.match(script, /activateRunStage/);
  assert.match(script, /lumensight-local-runbook-v2/);
  assert.match(script, /const total = runChecks\.length/);
  assert.match(script, /activateEditorView/);
  assert.match(script, /editorTourDescriptions/);
  assert.match(script, /import \* as THREE from "\.\/vendor\/three\.module\.min\.js"/);
  assert.match(script, /new THREE\.WebGLRenderer/);
  assert.match(script, /new THREE\.PerspectiveCamera/);
  assert.match(script, /new THREE\.BoxGeometry/);
  assert.match(script, /new THREE\.CameraHelper/);
  assert.match(script, /new THREE\.TubeGeometry/);
  assert.match(script, /createStaticThreeScene/);
  assert.ok(threeModule.length > 300_000, "bundled Three.js module must be present");
  assert.doesNotMatch(html + css + script, /codex-preview|database/);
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
