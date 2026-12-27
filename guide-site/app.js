import {guideDestinations, scenarioExample, searchContent, searchGuide, searchText, setupLinks, shortcutPattern, stageHref} from "./guide-state.js";
import {mountSettings} from "./guide-settings.js";

const $ = (selector) => document.querySelector(selector);
const all = (selector) => [...document.querySelectorAll(selector)];

// Keep the ten original step numbers so a printed guide, a shared link, and
// the source runbook all refer to the same command.
const stageLinks = all("[data-run-stage]");
const panels = all("[data-run-panel]");
const stagePicker = $(".stage-picker select");
const storageKey = "lumensight-local-runbook-v2";
function readSetting(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}
const routes = all("[data-route]").map((link) => {
  const id = link.dataset.route;
  const steps = link.dataset.steps.split(" ");
  const key = id === "property" ? storageKey : storageKey + "-" + id;
  const saved = readSetting(key);
  const completed = new Set(steps.filter((step) => Array.isArray(saved) && saved.includes(step)));
  return {id, link, steps, key, completed, name: link.querySelector("h3").textContent};
});
const currentHref = () => location.hash.replace(/^#run-panel-/, "#setup-property-");
let currentRoute = routes.find((route) => route.id === readSetting(storageKey + "-route"));
let lastSetup = {route: currentRoute?.id ?? "", step: ""};
let saved = new Set();
const savedDialog = $(".saved-guide");
const saveStep = $("[data-save-step]");
const firstUnchecked = $("[data-first-unchecked]");
const lastViewed = $(".hero [data-last-step]");

function updateProgress() {
  const start = $("[data-start]");
  start.href = "#run-local";
  start.querySelector("span").textContent = "Start setup";
  lastViewed.hidden = true;
  lastViewed.removeAttribute("href");
  for (const route of routes) {
    const {link, completed, steps} = route;
    const links = setupLinks(route, lastSetup);
    const started = completed.size > 0;
    link.href = links.card;
    link.classList.toggle("has-progress", started);
    link.querySelector("small").textContent = started
      ? completed.size + " of " + steps.length + " complete"
      : steps.length + " steps";
    if (links.resume) {
      start.href = links.resume;
      start.querySelector("span").textContent = "Resume setup";
    }
    if (links.lastViewed) {
      lastViewed.href = links.lastViewed;
      lastViewed.hidden = links.lastViewed === links.resume;
      lastViewed.textContent = "Last viewed · " + route.name + " · " + lastSetup.step.padStart(2, "0") +
        " " + destinations.get(links.lastViewed).title;
    }
    if (route !== currentRoute || $("#runbook").hidden || !stagePicker.value) continue;
    renderSaveButton(saveStep, destinations.get(stagePicker.value));
    $("[data-run-progress]").max = steps.length;
    $("[data-run-progress]").value = completed.size;
    $("[data-run-progress-label]").textContent = completed.size + " of " + steps.length + " complete";
    firstUnchecked.hidden = !links.firstUnchecked || links.firstUnchecked === stagePicker.value;
    if (!firstUnchecked.hidden) {
      const next = destinations.get(links.firstUnchecked);
      firstUnchecked.href = next.href;
      firstUnchecked.textContent = "First unchecked · " + next.title;
    }
    for (const tab of stageLinks) {
      const id = tab.dataset.runStage;
      tab.classList.toggle("is-complete", completed.has(id));
      tab.querySelector("b").textContent = completed.has(id) ? "✓" : id.padStart(2, "0");
      const option = stagePicker.options[steps.indexOf(id)];
      if (option) option.textContent = id.padStart(2, "0") + " · " + tab.querySelector("span").textContent +
        (completed.has(id) ? " · Done" : "");
    }
    all("[data-run-check]").forEach((input) => {
      input.checked = completed.has(input.dataset.runCheck);
    });
  }
  updateHelpReturn();
}

const prerequisites = [
  ["node --version", "24"],
  ["pnpm --version", "11.5.1"],
  ["docker compose version", "Docker Compose", ["proof", "desktop", "property"]],
  ["git --version", "native build", ["editor", "desktop", "property"]],
  ["cmake --version", "3.22 or newer", ["editor", "desktop", "property"]],
];
const routeIntro = {
  proof: "Run the protocol checks in Docker without connecting cameras, lights, or a phone.",
  desktop: "Use Docker Compose and Studio to create an account and a draft home. Keep the local server on loopback.",
  editor: "Build Studio, then choose Model editor to open the furnished demo. You can work without an account or a property edge.",
  property: "Prepare a Linux edge, trusted TLS, a phone, fixed cameras, and Home Assistant. Start with the workstation tools below.",
};

const appliesTo = (node, route) => node.dataset.only.split(" ").includes(route.id);

// Search and navigation must present the same checks and endpoint for a setup.
function configurePanel(panel, route) {
  const desktop = route.id === "desktop";
  if (panel.dataset.runPanel === "1") {
    const checks = prerequisites.filter(([, , forRoutes]) => !forRoutes || forRoutes.includes(route.id));
    panel.querySelector("[data-route-intro]").textContent = routeIntro[route.id] + " Run these checks from the repository root.";
    panel.querySelector("code").textContent = checks.map(([cmd, note]) => cmd.padEnd(24) + "# " + note).join("\n");
    panel.querySelector(".copy").dataset.copy = checks.map(([cmd]) => cmd).join("\n");
  } else if (panel.dataset.runPanel === "5") {
    panel.querySelector("[data-control-origin]").textContent = desktop
      ? "http://127.0.0.1:8787" : "https://CHANGE_ME_CONTROL_PLANE_HOST";
  } else if (panel.dataset.runPanel === "10") {
    panel.querySelector("h3").textContent = desktop ? "Review the local property" : "Review the property in shadow mode";
    panel.querySelector(".panel-heading p").textContent = desktop
      ? "Open the property from Step 06. Stop services without deleting volumes when you finish."
      : "Shadow mode computes decisions without sending physical commands. Only the Owner can enable automation.";
  }
}

function activateRunStage(route, stage) {
  currentRoute = route;
  lastSetup = {route: route.id, step: stage};
  settings.save();
  const {steps} = route;
  const index = steps.indexOf(stage);
  $("#route-title").textContent = route.name;
  stagePicker.replaceChildren();
  for (const tab of stageLinks) {
    const id = tab.dataset.runStage;
    tab.hidden = !steps.includes(id);
    if (tab.hidden) {
      tab.removeAttribute("aria-current");
      continue;
    }
    tab.href = stageHref(route, id);
    if (id === stage) tab.setAttribute("aria-current", "step");
    else tab.removeAttribute("aria-current");
    stagePicker.add(new Option("", tab.hash, false, id === stage));
  }
  for (const panel of panels) {
    panel.classList.toggle("outside-route", !steps.includes(panel.dataset.runPanel));
    panel.hidden = panel.dataset.runPanel !== stage;
    configurePanel(panel, route);
  }
  all("[data-only]").forEach((node) => {
    node.hidden = !appliesTo(node, route);
  });

  const help = destinations.get(stagePicker.value).help;
  $(".step-help")?.remove();
  if (help.length) {
    const menu = topicMenu("Troubleshoot this step", help);
    menu.classList.add("step-help");
    $("#run-panel-" + stage + " .panel-heading").append(menu);
  }

  const prev = $("[data-prev]");
  prev.href = index ? stageHref(route, steps[index - 1]) : "#run-local";
  prev.textContent = index ? "← Previous" : "← All setups";
  const next = $("[data-next]");
  next.href = steps[index + 1] ? stageHref(route, steps[index + 1]) : "#library";
  next.textContent = steps[index + 1] ? "Next step →" : "Guide reference →";
  updateProgress();
}

stagePicker.addEventListener("change", () => { location.hash = stagePicker.value; });
all("[data-run-check]").forEach((input) => {
  input.addEventListener("change", () => {
    const {completed} = currentRoute;
    lastSetup = {route: currentRoute.id, step: input.dataset.runCheck};
    if (input.checked) completed.add(input.dataset.runCheck);
    else completed.delete(input.dataset.runCheck);
    settings.save();
    updateProgress();
  });
});

const chapters = all("main > .section");
const overview = all("#top, #run-local, #library");
const navLinks = all(".navigation a");
const guideTitle = document.title;
let currentTopic;
let helpOrigin;
const helpReturn = document.createElement("a");
helpReturn.className = "return-step";

function updateHelpReturn() {
  // A searched or saved symptom can be unrelated to the last setup.
  const step = destinations.get(helpOrigin || lastViewed.hash);
  if (!step?.help?.includes(currentTopic)) {
    helpReturn.remove();
    return;
  }
  helpReturn.href = step.href;
  helpReturn.textContent = "← Back to " + step.kind + " · " + step.title;
  if (helpReturn.parentElement !== currentTopic.topic) currentTopic.topic.append(helpReturn);
}

function markTopic(entry) {
  // Another tab can change the last viewed step while this fix is open.
  if (!entry?.helpFor) helpOrigin = undefined;
  else if (!$("#runbook").hidden) helpOrigin = stagePicker.value;
  currentTopic?.topic.classList.remove("current-topic");
  currentTopic?.link.removeAttribute("aria-current");
  currentTopic = entry;
  entry?.topic.classList.add("current-topic");
  entry?.link.setAttribute("aria-current", "location");
  updateHelpReturn();
}

function setCurrentLink(id) {
  for (const link of navLinks) {
    if (link.hash === "#" + id) link.setAttribute("aria-current", "location");
    else link.removeAttribute("aria-current");
  }
}

// All chapters stay in the document for local search. Conventional hash
// links work with Back, Forward, bookmarks, and the editor’s local guide server.
function navigate(initial = false) {
  if (savedDialog.open) savedDialog.close();
  const id = location.hash.slice(1);
  const setup = /^#setup-([a-z]+)-(\d+)$/.exec(currentHref());
  const route = routes.find((item) => item.id === setup?.[1] && item.steps.includes(setup[2]));
  const destination = destinations.get(location.hash);
  const entry = destination?.topic ? destination : undefined;
  markTopic(entry);
  const topic = entry?.topic;
  const chapter = topic?.closest(".section") ?? destination?.chapter;
  const onOverview = !route && !chapter;
  overview.forEach((section) => { section.hidden = !onOverview; });
  $("#runbook").hidden = !route;
  $(".chapter-nav").hidden = !chapter;
  chapters.forEach((item) => { item.hidden = item !== chapter; });
  let target;
  if (route) {
    activateRunStage(route, setup[2]);
    target = $("#run-panel-" + setup[2] + " h3");
    setCurrentLink("run-local");
  } else if (chapter) {
    const next = chapters[chapters.indexOf(chapter) + 1];
    const link = $("[data-next-chapter]");
    link.href = next ? "#" + next.id : "#top";
    link.textContent = (next ? next.querySelector("h2").textContent : "Overview") + " →";
    if (topic?.matches("details")) topic.open = true;
    if (topic?.matches("[data-scenario]")) activateScenario(topic);
    if (topic?.matches("[data-editor-view-button]")) activateEditorView(topic);
    if (topic?.closest(".key-map") && shortcutFilter.value) {
      shortcutFilter.value = "";
      filterShortcuts();
    }
    target = topic?.querySelector("summary, h2, h3") ?? topic ?? chapter.querySelector("h2");
    setCurrentLink(["editor", "simulation"].includes(chapter.id) ? chapter.id : "library");
  } else {
    const section = overview.find((item) => item.id === id) ?? overview[0];
    target = section.querySelector("h1, h2");
    setCurrentLink(section.id);
    if (section.id !== "top") section.scrollIntoView();
  }
  if (initial && !route) updateProgress();
  document.title = onOverview ? guideTitle : (entry?.title ?? target.textContent) + " · LumenSight guide";
  if (topic) topic.scrollIntoView();
  else if (!onOverview || !["run-local", "library"].includes(id)) window.scrollTo(0, 0);
  if (!initial || topic) {
    if (!target.matches("summary, button")) target.tabIndex = -1;
    if (!initial) target.focus({preventScroll: true});
    else {
      // Native fragment handling can clear heading focus after DOMContentLoaded.
      window.addEventListener("load", () => {
        if (currentTopic === entry && document.activeElement === document.body) target.focus({preventScroll: true});
      }, {once: true});
    }
  }
}
$(".skip-link").addEventListener("click", (event) => {
  event.preventDefault();
  $("#main").focus();
  window.scrollTo(0, 0);
});
window.addEventListener("hashchange", () => navigate());
function markOverviewSection() {
  if ($("#top").hidden) return;
  const visible = overview.filter((item) => item.getBoundingClientRect().top < innerHeight * .38);
  setCurrentLink(visible.at(-1)?.id ?? "top");
}
window.addEventListener("scroll", markOverviewSection, {passive: true});
window.addEventListener("resize", markOverviewSection);

const finder = $(".finder");
const query = $("#query");
const results = $(".finder-results");

// Keep adjacent controls separate and index nested topics and changing tab
// panels at their own destinations, never as part of the surrounding text.
function guideText(root) {
  const parts = [];
  function read(node) {
    if (node.nodeType === Node.TEXT_NODE) parts.push(node.data);
    else if (node.nodeType === Node.ELEMENT_NODE &&
        !node.matches("[data-topic], .scenario-console, #scenario-command, #example-command, .editor-inspector, .editor-tourbar, .copy")) {
      node.childNodes.forEach(read);
    }
  }
  root.childNodes.forEach(read);
  return parts.join(" ");
}

function chapterEntries(section) {
  const title = $('#library a[href="#' + section.id + '"] strong').textContent;
  const chapter = {title, href: "#" + section.id, kind: "Reference", chapter: section, ...searchContent(guideText(section))};
  const topics = [...section.querySelectorAll("[data-topic], [data-scenario], [data-editor-view-button]")];
  const entries = topics.map(topic => {
    const {scenario, editorViewButton: view} = topic.dataset;
    const name = scenario || view ? topic.textContent[0] + topic.textContent.slice(1).toLowerCase()
      : topic.dataset.topic || topic.querySelector("summary, h2, h3").textContent;
    const entry = {title: name, href: "#" + topic.id, kind: title, topic};
    if (topic.dataset.helpFor) entry.helpFor = topic.dataset.helpFor.split(" ");
    if (scenario) return {...entry, ...examples.get(topic).search};
    const body = view ? editorTourDescriptions[view] + " " + guideText($('[data-editor-inspector="' + view + '"]'))
      : topic.matches(".movement-keys") ? topic.getAttribute("aria-label") : guideText(topic);
    return {...entry, ...searchContent(body, name)};
  });
  section.querySelector(".section-intro").append(topicMenu("In this chapter", entries, {save: true}));
  return [chapter, ...entries];
}

function topicMenu(title, entries, {save = false} = {}) {
  const menu = document.createElement("details");
  menu.className = "chapter-topics";
  const summary = document.createElement("summary");
  summary.textContent = title;
  const links = document.createElement("nav");
  links.setAttribute("aria-label", summary.textContent);
  for (const entry of entries) {
    const link = document.createElement("a");
    link.href = entry.href;
    link.textContent = entry.title;
    const row = document.createElement("div");
    row.append(link);
    if (save) {
      entry.link = link;
      const button = document.createElement("button");
      button.className = "save-action";
      renderSaveButton(button, entry);
      button.addEventListener("click", () => toggleSaved(entry));
      entry.saveButton = button;
      row.append(button);
    }
    links.append(row);
  }
  links.addEventListener("click", followResult);
  menu.addEventListener("keydown", event => {
    if (!menu.open || event.key !== "Escape" || event.isComposing || event.defaultPrevented ||
        event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    menu.open = false;
    summary.focus();
  });
  menu.append(summary, links);
  return menu;
}

function renderSearch() {
  const matches = searchGuide(index, query.value, currentRoute?.id);
  $(".finder-label").textContent = !query.value.trim() ? "Browse the guide"
    : matches.length ? matches.length + (matches.length === 1 ? " result" : " results")
    : "No matches. Try a tool, key, or command.";
  results.replaceChildren(...matches.map((entry) => {
    const link = document.createElement("a");
    const kind = document.createElement("small");
    kind.textContent = entry.kind;
    link.href = entry.href;
    const name = document.createElement("span");
    name.textContent = entry.title;
    link.append(name, kind);
    if (entry.preview) {
      const preview = document.createElement("span");
      preview.className = "finder-preview";
      preview.textContent = entry.preview;
      link.append(preview);
    }
    return link;
  }));
  results.scrollTop = 0;
}
function openSearch(browse = false) {
  if (browse) query.value = "";
  renderSearch();
  const start = browse ? results.firstElementChild : query;
  finder.querySelector("[autofocus]")?.removeAttribute("autofocus");
  start.setAttribute("autofocus", "");
  finder.showModal();
  if (!browse) query.select();
}
$("[data-search]").addEventListener("click", () => openSearch());
$("[data-menu]").addEventListener("click", () => openSearch(true));
$("[data-close]").addEventListener("click", () => finder.close());
function followResult(event) {
  const link = event.target.closest("a");
  if (!link || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  link.closest("dialog")?.close();
  link.closest("details")?.removeAttribute("open");
  if (link.hash === location.hash) {
    event.preventDefault();
    navigate();
  }
}
results.addEventListener("click", followResult);
query.addEventListener("input", renderSearch);
finder.addEventListener("keydown", (event) => {
  if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === "Escape") {
    event.preventDefault();
    finder.close();
    return;
  }
  if (event.target !== query && !results.contains(event.target)) return;
  if (event.key === "Enter" && event.target === query) {
    event.preventDefault();
    results.firstElementChild?.click();
  }
  if (event.target !== query && (event.key === "Home" || event.key === "End")) {
    event.preventDefault();
    (event.key === "Home" ? results.firstElementChild : results.lastElementChild).focus();
    return;
  }
  if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  const choices = [query, ...results.children];
  const direction = event.key === "ArrowDown" ? 1 : -1;
  choices[(choices.indexOf(document.activeElement) + direction + choices.length) % choices.length].focus();
});
document.addEventListener("keydown", (event) => {
  if (event.isComposing || event.defaultPrevented || event.altKey || event.target.isContentEditable ||
      $("dialog[open]") || event.target.matches("input, select, textarea")) return;
  if ((event.key === "/" && !event.ctrlKey && !event.metaKey) ||
      (event.key.toLowerCase() === "k" && !event.shiftKey && (event.ctrlKey || event.metaKey))) {
    event.preventDefault();
    openSearch();
  }
});

const shortcutFilter = $(".shortcut-filter input");
shortcutFilter.addEventListener("input", filterShortcuts);
function filterShortcuts() {
  const term = searchText(shortcutFilter.value);
  const shortcut = shortcutPattern(term);
  let count = 0;
  for (const group of all(".key-groups article")) {
    const keys = [...group.querySelectorAll("kbd")];
    for (const key of keys) {
      const action = key.nextElementSibling;
      const text = [group.querySelector("p"), key, action].map((node) => node.textContent).join(" ");
      key.hidden = action.hidden = shortcut ? !shortcut.test(searchText(key.textContent)) : !searchText(text).includes(term);
      if (!key.hidden) count++;
    }
    group.hidden = keys.every((key) => key.hidden);
  }
  const movement = $(".movement-keys");
  movement.hidden = !searchText(movement.getAttribute("aria-label")).includes(term);
  $(".shortcut-status").textContent = count || !movement.hidden ? "" : "No shortcuts match this filter.";
}

const scenarios = {
  sheet: {
    title: "No level numbers. Just a sheet at Y=1.5m.",
    description:
      "The observation is valid below the sheet, but gaze cannot reach the zone until the surface becomes inactive.",
  },
  patch: {
    title: "Weak evidence waits. Strong evidence becomes one revision.",
    description:
      "The same patch gate used by live reconstruction is driven with virtual evidence, committed, and then undone.",
  },
  mirror: {
    title: "A reflection never wins camera election.",
    description:
      "The camera-to-person ray crosses a mirror, so the ghost is rejected before fusion even with very high confidence.",
  },
  door: {
    title: "Sensor proof carves only a dynamic component.",
    description:
      "The visibility corridor is frame-local, restricted to the marked door, and disappears on the next empty frame.",
  },
  editor: {
    title: "Mesh editing is executable without the editor window.",
    description:
      "Sized primitives, zone extrusion, exact voxel edits, delete, undo, and redo run at the same deterministic transaction boundary as the native UI.",
  },
  path: {
    title: "A person's route is authored once and replayed exactly.",
    description:
      "Position and gaze keyframes share a deterministic transport; rates change how many fixed virtual steps run, never which visibility frames exist.",
  },
};

const scenarioTabs = all("[data-scenario]");
const scenarioCopyResets = [];
const examples = new Map(scenarioTabs.map(tab => {
  const id = tab.dataset.scenario;
  const template = $("#scenario-" + id);
  const example = scenarioExample(id, template.dataset.source, template.content.textContent, scenarios[id]);
  return [tab, {template, ...example}];
}));

const activateScenario = (tab, moveFocus = false) => {
  const {title, description, template, command, exampleCommand, download, filename} = examples.get(tab);
  for (const reset of scenarioCopyResets) reset();
  scenarioTabs.forEach((candidate) => {
    candidate.setAttribute("aria-selected", String(candidate === tab));
    candidate.tabIndex = candidate === tab ? 0 : -1;
  });
  const panel = document.querySelector("#scenario-panel");
  panel.setAttribute("aria-labelledby", tab.id);
  document.querySelector("#scenario-title").textContent = title;
  document.querySelector("#scenario-description").textContent = description;
  const {time, assertions} = template.dataset;
  document.querySelector("#scenario-time").textContent = time;
  document.querySelector("#scenario-assertions").textContent = assertions + " / " + assertions;
  document.querySelector("#scenario-command").textContent = command;
  $("#example-command").textContent = exampleCommand;
  const link = $("[data-download-example]");
  link.download = filename;
  link.href = download;
  document.querySelector("#scenario-code").replaceChildren(
    template.content.cloneNode(true),
  );
  if (moveFocus) tab.focus();
};

const mobileDemo = {
  capturing: false,
  offline: false,
  frames: 0,
  pending: 0,
};
const mobileNetwork = document.querySelector("[data-mobile-network]");
const mobileCapture = document.querySelector("[data-mobile-capture]");
const mobileGuidance = document.querySelector("[data-mobile-guidance]");
const mobileDetail = document.querySelector("[data-mobile-detail]");
const mobileOverlap = document.querySelector("[data-mobile-overlap]");
const mobileFrames = document.querySelector("[data-mobile-frames]");
const mobileSpoolLabel = document.querySelector("[data-mobile-spool-label]");
const mobileSpool = document.querySelector("[data-mobile-spool]");
const mobileOffline = document.querySelector("[data-mobile-offline]");

const renderMobileDemo = () => {
  if (!mobileNetwork || !mobileCapture) return;
  mobileNetwork.setAttribute("aria-pressed", String(mobileDemo.offline));
  mobileNetwork.title = mobileDemo.offline ? "Reconnect the sample controller" : "Simulate a network outage";
  mobileNetwork.querySelector("b").textContent =
    mobileDemo.offline ? "OFFLINE" : "PAIRED";
  mobileCapture.setAttribute("aria-pressed", String(mobileDemo.capturing));
  mobileCapture.querySelector("b").textContent =
    mobileDemo.capturing ? "Finish this pass" : "Start mapping pass";
  mobileGuidance.textContent = mobileDemo.capturing
    ? "Mapping in progress"
    : "Ready to capture";
  mobileDetail.textContent = mobileDemo.capturing
    ? "Keep previous surfaces in view. Depth and pose are stable."
    : mobileDemo.offline
      ? "Frames are safe on this device and will resume uploading later."
      : "Check the controller before starting. A connection drop during capture queues frames locally.";
  mobileOverlap.textContent = mobileDemo.frames ? "72%" : "—";
  mobileFrames.textContent = String(mobileDemo.frames);
  mobileSpoolLabel.textContent = mobileDemo.offline ? "SPOOLED" : "UPLOADED";
  mobileSpool.textContent = String(mobileDemo.offline ? mobileDemo.pending : mobileDemo.frames);
  mobileOffline.hidden = !mobileDemo.offline;
};

function sampleFrames() {
  const batch = 24;
  mobileDemo.frames += batch;
  if (mobileDemo.offline) mobileDemo.pending += batch;
}

mobileNetwork?.addEventListener("click", () => {
  mobileDemo.offline = !mobileDemo.offline;
  if (!mobileDemo.offline) mobileDemo.pending = 0;
  else if (mobileDemo.capturing) sampleFrames();
  renderMobileDemo();
});

mobileCapture?.addEventListener("click", () => {
  mobileDemo.capturing = !mobileDemo.capturing;
  if (mobileDemo.capturing) sampleFrames();
  renderMobileDemo();
});

renderMobileDemo();

const editorWindow = document.querySelector(".editor-window");
const editorScene = document.querySelector("#editor-scene");
let editorThreeScene = null;
const editorViewButtons = [
  ...document.querySelectorAll("[data-editor-view-button]"),
];
const editorInspectors = [
  ...document.querySelectorAll("[data-editor-inspector]"),
];
const editorTourCopy = document.querySelector("[data-editor-tour-copy]");
const editorTourDescriptions = {
  layout: "Inspect the selected table and its axes.",
  path: "Author position, gaze, timing, and path density without edit overlays.",
  runtime: "Inspect live tracks, occupancy, and actual-versus-desired light state.",
};

const activateEditorView = (button, moveFocus = false) => {
  if (!editorWindow || !editorScene) return;
  const view = button.dataset.editorViewButton;
  editorWindow.dataset.editorView = view;
  editorScene.setAttribute("aria-labelledby", button.id);
  editorViewButtons.forEach((candidate) => {
    const active = candidate === button;
    candidate.setAttribute("aria-selected", String(active));
    candidate.tabIndex = active ? 0 : -1;
  });
  editorInspectors.forEach((inspector) => {
    inspector.hidden = inspector.dataset.editorInspector !== view;
  });
  document.querySelectorAll("[data-editor-tool]").forEach((tool) => {
    tool.classList.toggle(
      "active-tool",
      tool.dataset.editorTool === (view === "path" ? "path" : "select"),
    );
  });
  if (editorTourCopy) editorTourCopy.textContent = editorTourDescriptions[view];
  editorThreeScene?.setMode(view);
  if (moveFocus) button.focus();
};

// Keep Back pointed at the previous instruction while exploring nearby topics.
function selectTopic(entry, replace) {
  if (replace) history.replaceState(history.state, "", entry.href);
  else history.pushState(null, "", entry.href);
  markTopic(entry);
  document.title = entry.title + " · LumenSight guide";
}

$(".troubleshooting").addEventListener("click", event => {
  const issue = event.target.closest("details[data-help-for] > summary")?.parentElement;
  if (!issue || issue.open || location.hash === "#" + issue.id) return;
  selectTopic(destinations.get("#" + issue.id), currentTopic?.helpFor !== undefined);
});

function bindTabs(tabs, activate) {
  function select(tab, focus) {
    activate(tab, focus);
    const editingTab = tabs.some(item => location.hash === "#" + item.id);
    selectTopic(destinations.get("#" + tab.id), editingTab);
  }
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const next = {
        ArrowRight: index + 1, ArrowDown: index + 1,
        ArrowLeft: index - 1, ArrowUp: index - 1,
        Home: 0, End: tabs.length - 1,
      }[event.key];
      if (typeof next !== "number") return;
      event.preventDefault();
      select(tabs[(next + tabs.length) % tabs.length], true);
    });
  });
}
bindTabs(scenarioTabs, activateScenario);
bindTabs(editorViewButtons, activateEditorView);
activateScenario(scenarioTabs[0]);

const index = [
  ...overview.map((section) => ({
    title: section.id === "top" ? "Overview" : section.querySelector("h2").textContent,
    href: "#" + section.id,
    kind: "Guide",
    text: "",
  })),
  ...chapters.flatMap(chapterEntries),
  ...routes.map((route) => ({
    title: route.name,
    get href() { return route.link.hash; },
    kind: "Setup",
    ...searchContent(guideText(route.link), route.name),
  })),
  ...panels.map((panel) => {
    const step = panel.dataset.runPanel;
    const tab = stageLinks.find(item => item.dataset.runStage === step);
    const variants = routes.filter(route => route.steps.includes(step)).map(route => {
      const copy = panel.cloneNode(true);
      configurePanel(copy, route);
      copy.querySelectorAll("[data-only]").forEach(node => {
        if (!appliesTo(node, route)) node.remove();
      });
      return {route: route.id, name: route.name, href: stageHref(route, step), ...searchContent(guideText(copy))};
    });
    return {title: tab.querySelector("span").textContent, kind: "Step " + step.padStart(2, "0"), variants};
  }),
];
const destinations = guideDestinations(index);
const savedList = $(".saved-list");
const saveCurrent = $("[data-save-current]");
const closeSaved = $("[data-close-saved]");

function renderSaveButton(button, place) {
  const active = saved.has(place.href);
  const label = button === saveStep ? "Save step" : "Save";
  button.textContent = active ? "Saved" : label;
  button.setAttribute("aria-label", label + " · " + place.title);
  button.setAttribute("aria-pressed", String(active));
}

function describePlace(node, place) {
  const kind = document.createElement("small");
  kind.textContent = place.kind;
  const title = document.createElement("strong");
  title.textContent = place.title;
  node.replaceChildren(kind, title);
}

function renderSaved() {
  const here = currentHref();
  const place = destinations.get(here);
  const back = $(".saved-guide [data-last-step]");
  back.hidden = !lastViewed.hash || lastViewed.hash === here;
  back.href = lastViewed.hash;
  back.textContent = lastViewed.textContent;
  $(".current-instruction").hidden = !place || saved.has(here);
  if (place) {
    describePlace($("[data-current-instruction]"), place);
    saveCurrent.setAttribute("aria-label", "Save " + place.title);
  }
  $(".saved-empty").hidden = saved.size > 0;
  const focused = document.activeElement;
  const previous = [...savedList.children].indexOf(focused?.parentElement);
  const focusedHref = savedList.children[previous]?.querySelector("a").hash;
  const ordered = [...saved].reverse();
  savedList.replaceChildren(...ordered.map(href => {
    const entry = destinations.get(href);
    const link = document.createElement("a");
    link.href = entry.href;
    describePlace(link, entry);
    const remove = document.createElement("button");
    remove.textContent = "Remove";
    remove.setAttribute("aria-label", "Remove " + entry.title + " · " + entry.kind);
    remove.addEventListener("click", () => toggleSaved(entry));
    const row = document.createElement("div");
    row.className = "saved-row";
    row.append(link, remove);
    return row;
  }));
  if (previous >= 0) {
    // Another tab can reorder the list. Keep the same instruction in focus
    // unless it was removed, then select its nearest neighbor.
    const index = saved.has(focusedHref) ? ordered.indexOf(focusedHref) : previous;
    const next = savedList.children[index] ?? savedList.lastElementChild;
    (next?.querySelector(focused.localName) ?? (place && !saved.has(here) ? saveCurrent : closeSaved)).focus();
  } else if (focused === saveCurrent && saved.has(here)) {
    savedList.children[ordered.indexOf(here)].querySelector("a").focus();
  }
}

function savedWarning() {
  return $(".storage-warning").hidden ? "" : "Changes are only in this tab. Export progress before reloading or closing it.";
}

function toggleSaved(entry) {
  const added = !saved.has(entry.href);
  if (added) saved.add(entry.href);
  else saved.delete(entry.href);
  settings.save();
  if (entry.saveButton) renderSaveButton(entry.saveButton, entry);
  if (entry.href === currentHref() && !$("#runbook").hidden) renderSaveButton(saveStep, entry);
  const status = savedDialog.open ? $("[data-saved-status]") : $("[data-save-status]");
  const action = added ? "Instruction saved." : "Instruction removed.";
  status.textContent = [action, savedWarning()].filter(Boolean).join(" ");
  if (savedDialog.open) renderSaved();
}

for (const button of [saveCurrent, saveStep]) {
  button.addEventListener("click", () => toggleSaved(destinations.get(currentHref())));
}
$("[data-saved]").addEventListener("click", () => {
  $("[data-saved-status]").textContent = savedWarning();
  renderSaved();
  savedDialog.showModal();
  savedDialog.scrollTop = 0;
  savedDialog.querySelector(".settings-content").scrollTop = 0;
});
closeSaved.addEventListener("click", () => savedDialog.close());
savedDialog.addEventListener("click", followResult);
const settings = mountSettings(routes, {
  destinations,
  snapshot: () => ({...lastSetup, saved: [...saved]}),
  restore: (data) => {
    // Preserve the visible setup's controls even when another tab or an
    // import changes which route should resume from the overview.
    lastSetup = {route: data.route, step: data.step ?? ""};
    if (!lastSetup.step) helpOrigin = undefined;
    if (!currentHref().startsWith("#setup-")) {
      currentRoute = routes.find(route => route.id === data.route);
    }
    if (data.saved) {
      const before = saved;
      saved = new Set(data.saved);
      for (const entry of destinations.values()) {
        if (entry.saveButton && before.has(entry.href) !== saved.has(entry.href)) {
          renderSaveButton(entry.saveButton, entry);
        }
      }
    }
    updateProgress();
    if (savedDialog.open) renderSaved();
  },
});
navigate(true);

for (const button of all("[data-copy]")) {
  const label = button.getAttribute("aria-label");
  const caption = button.textContent;
  button.setAttribute("aria-live", "polite");
  const content = () => button.dataset.copy || button.nextElementSibling.textContent;
  let timer;
  function reset() {
    clearTimeout(timer);
    button.textContent = caption;
    button.setAttribute("aria-label", label);
    button.classList.remove("copied");
  }
  if (button.closest("#simulation")) scenarioCopyResets.push(reset);
  button.addEventListener("click", async () => {
    reset();
    const value = content();
    try {
      await navigator.clipboard.writeText(value);
      if (value !== content()) return;
      button.textContent = "Copied";
      button.classList.add("copied");
    } catch {
      if (value !== content()) return;
      const range = document.createRange();
      range.selectNodeContents(button.nextElementSibling);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = "Selected";
    }
    button.setAttribute("aria-label", button.textContent);
    timer = window.setTimeout(reset, 1800);
  });
}

// Only create a WebGL context when the corresponding diagram is requested.
// The checklist, search, and inspectors keep working without a GPU.
const geometry = $(".model-switch");
const coverCanvas = $("[data-world-canvas]");
geometry.hidden = false;
let worldReady = false;
geometry.addEventListener("click", async () => {
  if (!worldReady) {
    geometry.disabled = true;
    try {
      const models = await import("./models.js");
      worldReady = models.drawWorld(coverCanvas);
    } catch {
      worldReady = false;
    }
    geometry.disabled = false;
    if (!worldReady) {
      geometry.hidden = true;
      $(".model-label").textContent = "Geometry needs WebGL";
      return;
    }
  }
  coverCanvas.hidden = !coverCanvas.hidden;
  geometry.setAttribute("aria-pressed", String(!coverCanvas.hidden));
  $(".model-label").textContent = coverCanvas.hidden ? "Sample home" : "Sample geometry";
});

const diagrams = new IntersectionObserver(async (entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    diagrams.unobserve(entry.target);
    const editor = entry.target === editorScene;
    try {
      const models = await import("./models.js");
      if (editor) {
        editorThreeScene = models.createEditorThreeScene(editorScene);
        editorThreeScene?.setMode(editorWindow.dataset.editorView);
      } else if (!models.drawElevations(entry.target)) {
        $(".principle-fallback").hidden = false;
      }
    } catch {
      $(editor ? "[data-webgl-fallback]" : ".principle-fallback").hidden = false;
    }
  }
});
diagrams.observe(editorScene);
diagrams.observe($("[data-principle-canvas]"));
