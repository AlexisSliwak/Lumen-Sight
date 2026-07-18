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
};

document.querySelectorAll("[data-copy]").forEach((button) => {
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

document.querySelectorAll("[data-scenario]").forEach((tab) => {
  tab.addEventListener("click", () => {
    const id = tab.dataset.scenario;
    const scenario = scenarios[id];
    document.querySelectorAll("[data-scenario]").forEach((candidate) => {
      candidate.setAttribute("aria-selected", String(candidate === tab));
    });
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
