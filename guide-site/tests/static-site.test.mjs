import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { createServer } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
    /property="og:image" content="https:\/\/lumensight-operator-guide\.sliwakalexis\.chatgpt\.site\/og-v2\.png"/,
  );
  assert.match(
    html,
    new RegExp(`SPATIAL TWIN / v${packageVersion.replaceAll(".", "\\.")}`),
  );
  assert.match(html, /A world without floors/);
  assert.match(html, /Build it\. Scan it\.<br><em>Simulate everything\.<\/em>/);
  assert.match(html, /id="quickstart"/);
  assert.match(html, /id="world-model"/);
  assert.match(html, /id="mobile"/);
  assert.match(html, /id="editor"/);
  assert.match(html, /id="simulation"/);
  assert.match(html, /\.\/scripts\/activate\.ps1/);
  assert.match(html, /bash \.\/scripts\/activate\.sh/);
  assert.match(html, /No manual vcpkg configuration is required/);
  assert.match(html, /Machine, repository, and configured team caches/);
  assert.match(html, /MinGW avoids an unused second dependency variant/);
  assert.match(html, /compiles selected test programs together only when checks need them/);
  assert.match(html, /avoiding a multi-minute glslang build/);
  assert.match(html, /Quick Check/);
  assert.match(html, /Scenario Tests/);
  assert.match(html, /Choose Tests/);
  assert.match(html, /terminal-height-aware viewport/);
  assert.match(html, /without blank erase-before-paint flashes/);
  assert.match(html, /high-contrast selection card/);
  assert.match(html, /focus marker/);
  assert.match(html, /Run Everything/);
  assert.match(html, /Choose Guide/);
  assert.match(html, /GUIDE RUNNING/);
  assert.match(html, /immediately returns to navigation/);
  assert.match(html, /reopen, refresh, or stop it/);
  assert.match(html, /CLI shutdown leaves nothing running/);
  assert.match(html, /Open Editor/);
  assert.match(html, /Everything looks good/);
  assert.match(html, /all 24 checks pass/);
  assert.match(html, /Node\.js\/npm or Flutter/);
  assert.match(html, /package managers/);
  assert.match(html, /installed or not installed/);
  assert.match(html, /exact command and source/);
  assert.match(html, /administrator permission/);
  assert.match(html, /protected machine-scoped Chocolatey/);
  assert.match(html, /WinGet lets its package installer own any UAC prompt/);
  assert.match(html, /download progress stays visible/i);
  assert.match(html, /failed installs show their reason/);
  assert.match(html, /reloads the machine and user PATH/);
  assert.match(html, /preserves the current process paths/);
  assert.match(html, /rescans known manager locations/);
  assert.match(html, /continues the pending check in the same console/);
  assert.match(
    html,
    /external parent terminal keeps its own environment until that shell refreshes it/i,
  );
  assert.match(html, /Codex never needs a full restart/);
  assert.match(html, /RUNNING, WAITING FOR YOU, DONE, NEEDS ATTENTION, or CANCELLED/);
  assert.match(html, /live heartbeat/);
  assert.match(html, /elapsed time/);
  assert.match(html, /overall step/);
  assert.match(html, /latest useful output/);
  assert.match(html, /cancellation guidance/);
  assert.match(html, /mobile package preparation/);
  assert.match(html, /START WALKTHROUGH/);
  assert.match(html, /Finish This Pass/);
  assert.match(html, /FULL-QUALITY FRAMES ARE SAFE ON THIS DEVICE/);
  assert.match(html, /flutter pub get/);
  assert.match(html, /flutter run/);
  assert.match(html, /Current scope:/);
  assert.match(html, /Camera pixels, production pairing credentials/);
  assert.match(html, /Browser, installer, and editor handoffs/);
  assert.match(html, /next action/);
  assert.doesNotMatch(html, /restart (?:Codex|the console)/i);
  assert.match(html, /lumen_editor_native/);
  assert.match(html, /Windows, Linux, and macOS/);
  assert.match(html, /Vulkan 1\.1/);
  assert.match(html, /volk and VMA/);
  assert.match(html, /MoltenVK runtime over Metal/);
  assert.match(html, /portable SDL\/software renderer/);
  assert.doesNotMatch(html, /Direct3D 11|GDI-compatible/);
  assert.match(html, /vcpkg\.json/);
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
  assert.match(html, /numbered position and gaze handles|numbered person waypoints/i);
  assert.match(html, /bottom deterministic timeline/i);
  assert.match(html, /0\.25x.*0\.5x.*1x.*2x.*4x/s);
  assert.match(html, /play, pause, resume, seek, reset, step/i);
  assert.match(html, /fixed 120 Hz virtual steps/);
  assert.match(html, /paths\.lvp/);
  assert.match(html, /Schema v2/);
  assert.match(html, /schema-v1 projects/i);
  assert.match(html, /24 checks pass/);
  assert.match(html, /Knife line/);
  assert.match(html, /SHOW ALL HIDDEN/);
  assert.match(html, /original hierarchy/);
  assert.match(html, /translucent references/);
  assert.match(html, /latched camera velocity/);
  assert.match(html, /without stretching the world/);
  assert.match(html, /head, torso, arms, and legs/);
  assert.match(html, /zones they can see directly/);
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
  assert.match(html, /does not run a person model on camera pixels/);
  assert.match(html, /no production person detector is installed/);
  assert.match(html, /image-to-light bridge is complete/);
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
  assert.match(css, /\.person-path/);
  assert.match(css, /\.timeline/);
  assert.match(css, /\.phone-shell/);
  assert.match(css, /grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(script, /navigator\.clipboard/);
  assert.match(script, /aria-live/);
  assert.match(script, /ArrowRight/);
  assert.match(script, /candidate\.tabIndex/);
  assert.match(script, /IntersectionObserver/);
  assert.match(script, /renderMobileDemo/);
  assert.match(script, /mobileDemo\.offline/);
  assert.match(script, /FINISH THIS PASS/);
  assert.doesNotMatch(html + css + script, /codex-preview|database|Sign in/);
});

test("contains only local static assets and no application backend", async () => {
  const html = await readFile(new URL("dist/index.html", root), "utf8");
  assert.doesNotMatch(html, /https?:\/\/[^"]+\.(js|css)/);
  assert.doesNotMatch(html, /<script[^>]+type="module"[^>]+src="https:/);
  await access(new URL("dist/styles.css", root));
  await access(new URL("dist/app.js", root));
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
    [fileURLToPath(new URL("scripts/serve.mjs", root)), "dist"],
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
