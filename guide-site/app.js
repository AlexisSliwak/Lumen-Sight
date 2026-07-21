const scenarios = {
  sheet: {
    title: "No level numbers. Just a sheet at Y=1.5m.",
    description:
      "The observation is valid below the sheet, but gaze cannot reach the zone until the surface becomes inactive.",
    time: "175 ms",
    assertions: "6 / 6",
  },
  patch: {
    title: "Weak evidence waits. Strong evidence becomes one revision.",
    description:
      "The same patch gate used by live reconstruction is driven with virtual evidence, committed, and then undone.",
    time: "2.0 s",
    assertions: "4 / 4",
  },
  mirror: {
    title: "A reflection never wins camera election.",
    description:
      "The camera-to-person ray crosses a mirror, so the ghost is rejected before fusion even with very high confidence.",
    time: "0 ms",
    assertions: "3 / 3",
  },
  door: {
    title: "Sensor proof carves only a dynamic component.",
    description:
      "The visibility corridor is frame-local, restricted to the marked door, and disappears on the next empty frame.",
    time: "50 ms",
    assertions: "3 / 3",
  },
  editor: {
    title: "Mesh editing is executable without the editor window.",
    description:
      "Sized primitives, zone extrusion, exact voxel edits, delete, undo, and redo run at the same deterministic transaction boundary as the native UI.",
    time: "110 ms",
    assertions: "49 / 49",
  },
  path: {
    title: "A person's route is authored once and replayed exactly.",
    description:
      "Position and gaze keyframes share a deterministic transport; rates change how many fixed virtual steps run, never which visibility frames exist.",
    time: "2.0 s",
    assertions: "transport + pose",
  },
};

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", async () => {
    const value = button.dataset.copy;
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = "COPIED";
      button.classList.add("copied");
      window.setTimeout(() => {
        button.textContent = "COPY";
        button.classList.remove("copied");
      }, 1400);
    } catch {
      button.textContent = "SELECT";
    }
  });
});

const scenarioTabs = [...document.querySelectorAll("[data-scenario]")];
const activateScenario = (tab, moveFocus = false) => {
  const id = tab.dataset.scenario;
  const scenario = scenarios[id];
  scenarioTabs.forEach((candidate) => {
    candidate.setAttribute("aria-selected", String(candidate === tab));
    candidate.tabIndex = candidate === tab ? 0 : -1;
  });
  const panel = document.querySelector("#scenario-panel");
  panel.setAttribute("aria-labelledby", tab.id);
  document.querySelector("#scenario-title").textContent = scenario.title;
  document.querySelector("#scenario-description").textContent =
    scenario.description;
  document.querySelector("#scenario-time").textContent = scenario.time;
  document.querySelector("#scenario-assertions").textContent =
    scenario.assertions;
  const template = document.querySelector(`#scenario-${id}`);
  document.querySelector("#scenario-code").replaceChildren(
    template.content.cloneNode(true),
  );
  if (moveFocus) tab.focus();
};

scenarioTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => activateScenario(tab));
  tab.addEventListener("keydown", (event) => {
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % scenarioTabs.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + scenarioTabs.length) % scenarioTabs.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = scenarioTabs.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    activateScenario(scenarioTabs[next], true);
  });
});

const sections = [...document.querySelectorAll("main section[id]")];
const navigation = [...document.querySelectorAll(".desktop-nav a")];
const observer = new IntersectionObserver(
  (entries) => {
    const visible = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
    if (!visible) return;
    navigation.forEach((link) => {
      link.classList.toggle(
        "active",
        link.getAttribute("href") === `#${visible.target.id}`,
      );
    });
  },
  { rootMargin: "-25% 0px -60% 0px", threshold: [0.05, 0.25, 0.5] },
);
sections.forEach((section) => observer.observe(section));

const progress = document.querySelector("#reading-progress");
const updateProgress = () => {
  const maximum = document.documentElement.scrollHeight - window.innerHeight;
  const percent = maximum > 0 ? (window.scrollY / maximum) * 100 : 0;
  progress.style.height = `${Math.min(100, Math.max(0, percent))}%`;
};
window.addEventListener("scroll", updateProgress, { passive: true });
updateProgress();

const scene = document.querySelector("#hero-scene");
if (scene && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  scene.addEventListener("pointermove", (event) => {
    const bounds = scene.getBoundingClientRect();
    const x = (event.clientX - bounds.left) / bounds.width - 0.5;
    const y = (event.clientY - bounds.top) / bounds.height - 0.5;
    scene.style.transform = `rotateY(${x * 2.5}deg) rotateX(${-y * 2}deg)`;
  });
  scene.addEventListener("pointerleave", () => {
    scene.style.transform = "";
  });
}

const mobileDemo = {
  capturing: false,
  offline: false,
  frames: 0,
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
  mobileNetwork.querySelector("b").textContent =
    mobileDemo.offline ? "OFFLINE" : "PAIRED";
  mobileCapture.setAttribute("aria-pressed", String(mobileDemo.capturing));
  mobileCapture.querySelector("b").textContent =
    mobileDemo.capturing ? "FINISH THIS PASS" : "START WALKTHROUGH";
  mobileGuidance.textContent = mobileDemo.capturing
    ? "MOVE SLOWLY AROUND THE SPACE"
    : "READY FOR A NEW PASS";
  mobileDetail.textContent = mobileDemo.capturing
    ? "Keep previous surfaces in view. Depth and pose are stable."
    : mobileDemo.offline
      ? "Frames are safe on this device and will resume uploading later."
      : "The worker is paired. Capture can continue without a connection.";
  mobileOverlap.textContent = mobileDemo.frames ? "72%" : "—";
  mobileFrames.textContent = String(mobileDemo.frames);
  mobileSpoolLabel.textContent = mobileDemo.offline ? "SPOOLED" : "UPLOADED";
  mobileSpool.textContent = String(mobileDemo.frames);
  mobileOffline.hidden = !mobileDemo.offline;
};

mobileNetwork?.addEventListener("click", () => {
  mobileDemo.offline = !mobileDemo.offline;
  renderMobileDemo();
});

mobileCapture?.addEventListener("click", () => {
  mobileDemo.capturing = !mobileDemo.capturing;
  if (mobileDemo.capturing) mobileDemo.frames += 24;
  renderMobileDemo();
});

renderMobileDemo();

const editorWindow = document.querySelector(".editor-window");
const editorScene = document.querySelector("#editor-scene");
const editorViewButtons = [
  ...document.querySelectorAll("[data-editor-view-button]"),
];
const editorInspectors = [
  ...document.querySelectorAll("[data-editor-inspector]"),
];
const editorTourCopy = document.querySelector("[data-editor-tour-copy]");
const editorTourDescriptions = {
  layout: "Shape one selected object in a coherent room.",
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
  if (moveFocus) button.focus();
};

editorViewButtons.forEach((button, index) => {
  button.addEventListener("click", () => activateEditorView(button));
  button.addEventListener("keydown", (event) => {
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % editorViewButtons.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + editorViewButtons.length) % editorViewButtons.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = editorViewButtons.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    activateEditorView(editorViewButtons[next], true);
  });
});

const runTabs = [...document.querySelectorAll("[data-run-stage]")];
const runPanels = [...document.querySelectorAll("[data-run-panel]")];
const runChecks = [...document.querySelectorAll("[data-run-check]")];
const runProgress = document.querySelector("[data-run-progress]");
const runProgressLabel = document.querySelector("[data-run-progress-label]");
const runStorageKey = "lumensight-local-runbook-v1";

const activateRunStage = (tab, moveFocus = false) => {
  const stage = tab.dataset.runStage;
  runTabs.forEach((candidate) => {
    const active = candidate === tab;
    candidate.setAttribute("aria-selected", String(active));
    candidate.tabIndex = active ? 0 : -1;
  });
  runPanels.forEach((panel) => {
    panel.hidden = panel.dataset.runPanel !== stage;
  });
  if (moveFocus) tab.focus();
};

runTabs.forEach((tab, index) => {
  tab.addEventListener("click", () => activateRunStage(tab));
  tab.addEventListener("keydown", (event) => {
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % runTabs.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index - 1 + runTabs.length) % runTabs.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = runTabs.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    activateRunStage(runTabs[next], true);
  });
});

const readRunProgress = () => {
  try {
    return new Set(JSON.parse(localStorage.getItem(runStorageKey) ?? "[]"));
  } catch {
    return new Set();
  }
};

const writeRunProgress = (completed) => {
  try {
    localStorage.setItem(runStorageKey, JSON.stringify([...completed]));
  } catch {
    // Progress remains useful for this visit when storage is unavailable.
  }
};

const completedRunStages = readRunProgress();
const renderRunProgress = () => {
  runChecks.forEach((checkbox) => {
    checkbox.checked = completedRunStages.has(checkbox.dataset.runCheck);
  });
  runTabs.forEach((tab) => {
    tab.classList.toggle(
      "is-complete",
      completedRunStages.has(tab.dataset.runStage),
    );
  });
  const count = completedRunStages.size;
  if (runProgress) runProgress.style.width = `${(count / 8) * 100}%`;
  if (runProgressLabel) runProgressLabel.textContent = `${count} / 8 complete`;
};

runChecks.forEach((checkbox) => {
  checkbox.addEventListener("change", () => {
    if (checkbox.checked) completedRunStages.add(checkbox.dataset.runCheck);
    else completedRunStages.delete(checkbox.dataset.runCheck);
    writeRunProgress(completedRunStages);
    renderRunProgress();
  });
});

renderRunProgress();
