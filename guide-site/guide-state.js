export const archiveFormat = "lumensight-guide-v1";
export const maximumArchiveBytes = 32768;
export const project = "https://github.com/AlexisSliwak/Lumen-Sight";
export const defaults = Object.freeze({channel: "stable", alerts: true, automatic: false});

export const stageHref = (route, stage) => "#setup-" + route.id + "-" + stage;

export function setupLinks(route, lastSetup) {
  const next = route.steps.find(step => !route.completed.has(step));
  const firstUnchecked = next && stageHref(route, next);
  const selected = lastSetup.route === route.id;
  return {
    card: firstUnchecked ?? stageHref(route, route.steps[0]),
    firstUnchecked,
    resume: selected && route.completed.size > 0 ? firstUnchecked : undefined,
    lastViewed: selected && lastSetup.step ? stageHref(route, lastSetup.step) : undefined,
  };
}

const foldText = value => value.toLowerCase().replaceAll("’", "'");

export function searchText(value) {
  return foldText(value)
    .replaceAll("⌘", "ctrl ").replaceAll("⇧", "shift ").replaceAll("⌥", "alt ")
    .replace(/\b(?:cmd|command|control)(?=\s*[-+])/g, "ctrl")
    .replace(/\b(ctrl|shift|alt)\s*[-+]\s*/g, "$1 ")
    .trim().replace(/\s+/g, " ");
}

export function searchContent(value, title = "") {
  const body = value.trim().replace(/\s+/g, " ").replace(/ +([.,;:!?])(?= |$)/g, "$1");
  const source = foldText(body).startsWith(foldText(title)) ? body.slice(title.length).trimStart() : body;
  return {source, text: searchText(body)};
}

export function scenarioExample(id, file, code, {title, description}) {
  const simulator = "./build/managed/debug/lumen_sim ";
  const filename = "lumensight-" + id + ".sim";
  const download = "data:text/plain;charset=utf-8," + encodeURIComponent(code + "\n");
  const exampleCommand = simulator + filename;
  const command = "mkdir -p work\n" + simulator + "scenarios/" + file + " --trace work/" + id + ".jsonl";
  const search = searchContent([file, title, description, code, command, exampleCommand].join(" "));
  return {title, description, command, filename, download, exampleCommand, search};
}

function preview(source, phrase, terms) {
  if (!source || !phrase) return "";
  if (source.length <= 150) return source;
  const lower = foldText(source);
  const match = [phrase, ...terms].find(term => lower.includes(term));
  const offset = match ? lower.indexOf(match) : 0;
  let start = Math.max(0, offset - 40);
  const word = source.lastIndexOf(" ", start);
  if (word >= start - 20) start = word + 1;
  const sentence = source.lastIndexOf(". ", offset);
  if (sentence >= start) start = sentence + 2;
  let end = start + 144;
  const space = source.lastIndexOf(" ", end);
  if (end < source.length && space > offset) end = space;
  return (start ? "… " : "") + source.slice(start, end).trim() + (end < source.length ? " …" : "");
}

export function shortcutPattern(phrase) {
  // A typed shortcut is one command. Ctrl+S must not match Ctrl+Shift+S.
  return /^(?:(?:(?:ctrl|shift|alt) )+[a-z0-9]+|f[1-9][0-9]?)$/.test(phrase)
    ? new RegExp("\\b" + phrase + "\\b") : null;
}

export function searchGuide(index, query, currentRoute) {
  const phrase = searchText(query);
  const terms = phrase ? [...new Set(phrase.split(" "))].sort((a, b) => b.length - a.length) : [];
  const shortcut = shortcutPattern(phrase);
  const results = [];
  for (const entry of index) {
    if ((entry.variants || entry.topic) && !terms.length) continue;
    const title = searchText(entry.title);
    const missing = terms.filter(term => !title.includes(term));
    const chapter = entry.topic ? searchText(entry.kind) : "";
    // "Mobile uploads" can use the chapter name, but "mobile" alone
    // shouldn't list every topic in the chapter.
    const matches = text => {
      if (shortcut) return shortcut.test(title) || shortcut.test(text);
      return missing.every(term => text.includes(term) || chapter.includes(term)) &&
        (missing.length < terms.length || !chapter || terms.some(term => text.includes(term)));
    };
    let step;
    if (entry.variants) {
      const options = entry.variants.filter(item => matches(item.text));
      step = options.find(item => item.route === currentRoute) ??
        options.find(item => item.route === "property") ?? options[0];
      if (!step) continue;
    } else if (!matches(entry.text)) continue;
    const {text, source} = step ?? entry;
    const exact = title === phrase ? 3 : title.includes(phrase) ? 2 :
      terms.length > 1 && text.includes(phrase) ? 1 : 0;
    results.push({
      title: entry.title,
      href: step?.href ?? entry.href,
      kind: step ? entry.kind + " · " + step.name : entry.kind,
      preview: preview(source, phrase, missing),
      score: exact * (terms.length + 1) + terms.length - missing.length,
    });
  }
  return results.sort((a, b) => b.score - a.score);
}

// A setup card points to a different step as its checklist changes. Save only
// concrete destinations, including each route's version of a shared step.
export function guideDestinations(index) {
  const places = new Map();
  const troubleshooting = index.filter(entry => entry.topic && entry.helpFor);
  for (const entry of index) {
    if (entry.chapter || entry.topic) places.set(entry.href, entry);
    for (const variant of entry.variants ?? []) {
      const help = troubleshooting.filter(topic => topic.helpFor.includes(variant.href));
      places.set(variant.href, {href: variant.href, title: entry.title, kind: entry.kind + " · " + variant.name, help});
    }
  }
  return places;
}

function requireValid(value) {
  if (!value) throw new Error("Use an unmodified LumenSight guide export. Your progress is unchanged.");
}

export function parseArchive(text, routes, destinations) {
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
  const route = routes.find(route => route.id === archive.route);
  requireValid(archive.route === "" || route);
  const data = {format: archiveFormat, route: archive.route, progress, preferences: {channel, alerts, automatic}};
  // Older v1 exports have neither field. Never accept arbitrary links or
  // imported display text, even when a file claims to come from this guide.
  if (archive.step !== undefined) {
    requireValid(archive.step === "" || route?.steps.includes(archive.step));
    data.step = archive.step;
  }
  if (archive.saved !== undefined) {
    const {saved} = archive;
    requireValid(Array.isArray(saved) && saved.length <= destinations?.size &&
      saved.every(href => destinations.has(href)) && new Set(saved).size === saved.length);
    data.saved = saved;
  }
  return data;
}

export function parseProfile(text, routes, destinations) {
  const stored = JSON.parse(text);
  const parse = value => parseArchive(JSON.stringify(value), routes, destinations);
  const archive = parse(stored.archive);
  const answered = stored.answered === true;
  if (!answered) archive.preferences.automatic = false;
  const dismissed = typeof stored.dismissed === "string" ? stored.dismissed : "";
  let previous;
  if (stored.previous) {
    // A retired destination can invalidate undo without affecting the current profile.
    try { previous = parse(stored.previous); } catch { previous = undefined; }
  }
  return {archive, answered, dismissed, previous};
}

export function replaceProgress(current, incoming) {
  const previous = {...current};
  // Clearing checklists and importing an older backup leave saved links
  // alone. An undo must also keep any links saved since that action.
  if (incoming.saved === undefined) delete previous.saved;
  const preferences = {...incoming.preferences, automatic: current.preferences.automatic};
  return {previous, next: {...incoming, saved: incoming.saved ?? current.saved, preferences}};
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
