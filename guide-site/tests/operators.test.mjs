import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import test from "node:test";
import {fileURLToPath} from "node:url";
import {scenarioExample} from "../guide-state.js";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const root = resolve(repository, process.env.LUMEN_NATIVE_ROOT || "build/managed/debug");
const executable = process.platform === "win32" ? "lumen_sim.exe" : "lumen_sim";
const simulator = [root, join(root, process.env.LUMEN_CONFIGURATION || "Debug")]
  .map(directory => join(directory, executable)).find(existsSync);
assert.ok(simulator, "Build lumen_sim first or set LUMEN_NATIVE_ROOT to the native build directory.");

const tabs = [...html.matchAll(/data-scenario="(\w+)"/g)].map(match => match[1]);
const examples = [...html.matchAll(
  /<template id="scenario-(\w+)" data-source="([\w]+\.sim)" data-time="([\d.]+) (ms|s)" data-assertions="(\d+)"><code>([\s\S]*?)<\/code><\/template>/g,
)];

test("every simulation tab points to a named example", () => {
  assert.ok(tabs.length > 0);
  assert.deepEqual(examples.map(match => match[1]).sort(), tabs.sort());
});

for (const [, id, source, time, unit, count, code] of examples) {
  test(`the ${id} example and ${source} run as documented`, t => {
    const directory = mkdtempSync(join(tmpdir(), "lumensight-guide-"));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    const {filename, download} = scenarioExample(id, source, code, {title: "", description: ""});
    const example = join(directory, filename);
    const trace = join(directory, id + ".jsonl");
    const contents = decodeURIComponent(download.split(",")[1]);
    assert.equal(contents, code + "\n");
    writeFileSync(example, contents);
    const options = {cwd: directory, encoding: "utf8", timeout: 10000, windowsHide: true};
    const result = execFileSync(simulator, [example, "--trace", trace], options);
    assert.ok(result.includes(`PASS (${count} assertions, 0 failures)`), result);
    const final = JSON.parse(readFileSync(trace, "utf8").trim().split("\n").at(-1));
    assert.equal(final.time_ms, Number(time) * (unit === "s" ? 1000 : 1));
    const fixture = join(repository, "scenarios", source);
    const complete = execFileSync(simulator, [fixture, "--trace", trace], options);
    assert.match(complete, /PASS \(\d+ assertions, 0 failures\)/);
  });
}
