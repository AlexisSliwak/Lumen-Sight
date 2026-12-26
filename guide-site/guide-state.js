export const archiveFormat = "lumensight-guide-v1";
export const maximumArchiveBytes = 32768;
export const project = "https://github.com/AlexisSliwak/Lumen-Sight";
export const defaults = Object.freeze({channel: "stable", alerts: true, automatic: false});

export function searchText(value) {
  return value.toLowerCase()
    .replaceAll("⌘", "ctrl ").replaceAll("⇧", "shift ").replaceAll("⌥", "alt ")
    .replace(/\b(?:cmd|command|control)(?=\s*[-+])/g, "ctrl")
    .replace(/\b(ctrl|shift|alt)\s*[-+]\s*/g, "$1 ")
    .trim().replace(/\s+/g, " ");
}

export function searchGuide(index, query, currentRoute) {
  const phrase = searchText(query);
  const terms = phrase ? phrase.split(" ") : [];
  const results = [];
  for (const entry of index) {
    if (entry.variants && !terms.length) continue;
    const title = entry.title.toLowerCase();
    const missing = terms.filter(term => !title.includes(term));
    const matches = text => missing.every(term => text.includes(term));
    let step;
    if (entry.variants) {
      const options = entry.variants.filter(item => matches(item.text));
      step = options.find(item => item.route === currentRoute) ??
        options.find(item => item.route === "property") ?? options[0];
      if (!step) continue;
    } else if (!matches(entry.text)) continue;
    results.push({
      title: entry.title,
      href: step?.href ?? entry.href,
      kind: step ? entry.kind + " · " + step.name : entry.kind,
      score: terms.length - missing.length +
        (terms.length > 1 && (step?.text ?? entry.text).includes(phrase) ? 0.5 : 0),
    });
  }
  return results.sort((a, b) => b.score - a.score);
}

function requireValid(value) {
  if (!value) throw new Error("Use an unmodified LumenSight guide export. Your progress is unchanged.");
}

export function parseArchive(text, routes) {
  requireValid(typeof text === "string" && text.length <= maximumArchiveBytes);
  let archive;
  try { archive = JSON.parse(text); } catch { requireValid(false); }
  requireValid(archive?.format === archiveFormat && archive.progress && archive.preferences);
  requireValid(Object.keys(archive.progress).length === routes.length);
  const progress = {};
  for (const {id, steps} of routes) {
    const saved = archive.progress[id];
    requireValid(Array.isArray(saved) && saved.every(step => steps.includes(step)) &&
      new Set(saved).size === saved.length);
    progress[id] = saved;
  }
  const {channel, alerts, automatic} = archive.preferences;
  requireValid(["stable", "nightly"].includes(channel) && typeof alerts === "boolean" && typeof automatic === "boolean");
  requireValid(archive.route === "" || routes.some(route => route.id === archive.route));
  return {format: archiveFormat, route: archive.route, progress, preferences: {channel, alerts, automatic}};
}

export function parseBuild(value) {
  const match = typeof value === "string" && value.length < 80 &&
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-nightly\.(\d{12})\.([1-9]\d*))?$/.exec(value);
  if (!match) return;
  const parts = match.slice(1).filter(n => n !== undefined).map(Number);
  if (parts.every(Number.isSafeInteger)) return {version: value, parts, channel: match[4] ? "nightly" : "stable"};
}

function compare(left, right) {
  for (let i = 0; i < left.parts.length; i++) {
    const difference = left.parts[i] - right.parts[i];
    if (difference) return difference;
  }
  return 0;
}

export function selectRelease(data, running, channel) {
  const releases = channel === "nightly" ? data : [data];
  const options = [];
  if (Array.isArray(releases)) for (const release of releases) {
    if (release?.draft !== false || release.prerelease !== (channel === "nightly") ||
        typeof release.tag_name !== "string" || !release.tag_name.startsWith("v")) continue;
    const build = parseBuild(release.tag_name.slice(1));
    if (build?.channel === channel) options.push({build, release});
  }
  const selected = options.sort((a, b) => compare(b.build, a.build))[0];
  if (!selected) throw new Error("No published guide for this channel. Try the other channel or check later.");
  const {build, release} = selected;
  if (running.channel === channel && compare(build, running) <= 0) return null;
  const body = typeof release.body === "string" ? release.body.replaceAll("\r", "") : "";
  const notes = body.split("\n## Changes\n")[1]?.trim();
  if (!/^<!-- lumensight-guide-data 1 -->$/m.test(body) || !notes || notes.length > 65536) {
    throw new Error("This release cannot confirm support for your progress. Keep this guide and check again later.");
  }
  const file = "LumenSight-" + build.version + "-guide.html";
  const assets = Array.isArray(release.assets) && release.assets.filter(asset => asset?.name === file);
  if (typeof release.target_commitish !== "string" || !/^[a-f0-9]{40}$/.test(release.target_commitish) ||
      assets?.length !== 1 || typeof assets[0].digest !== "string" ||
      assets[0].state !== "uploaded" || !Number.isSafeInteger(assets[0].size) || assets[0].size <= 0 ||
      !/^sha256:[0-9a-f]{64}$/.test(assets[0].digest)) {
    throw new Error("The guide file is missing or still uploading. Keep this guide and check later.");
  }
  return {version: build.version, notes, sha256: assets[0].digest.slice("sha256:".length),
    href: project + "/releases/download/v" + build.version + "/" + file};
}

export async function findUpdate(running, channel, signal) {
  const source = "https://api.github.com/repos/AlexisSliwak/Lumen-Sight/releases";
  let data;
  try {
    const result = await fetch(source + (channel === "stable" ? "/latest" : "?per_page=100"),
      {credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", redirect: "error", signal});
    if (!result.ok) throw new Error();
    data = await result.json();
  } catch {
    throw new Error("Couldn’t reach GitHub Releases. Check your connection or try again later.");
  }
  return selectRelease(data, running, channel);
}
