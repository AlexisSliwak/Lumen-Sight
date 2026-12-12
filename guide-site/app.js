import * as THREE from "./vendor/three.module.min.js";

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
    const value = button.dataset.copy || button.nextElementSibling?.textContent;
    if (!value) return;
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

const createEditorThreeScene = (host) => {
  const canvas = host?.querySelector("[data-editor-canvas]");
  const fallback = host?.querySelector("[data-webgl-fallback]");
  if (!canvas) return null;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      canvas,
      powerPreference: "high-performance",
    });
  } catch {
    fallback.hidden = false;
    canvas.hidden = true;
    return null;
  }

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x07101c);
  scene.fog = new THREE.FogExp2(0x07101c, 0.035);

  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 80);
  const target = new THREE.Vector3(0, 1.05, 0);
  const orbit = new THREE.Spherical(11.4, 1.03, 0.78);

  const baseGroup = new THREE.Group();
  const layoutGroup = new THREE.Group();
  const pathGroup = new THREE.Group();
  const runtimeGroup = new THREE.Group();
  scene.add(baseGroup, layoutGroup, pathGroup, runtimeGroup);

  scene.add(new THREE.HemisphereLight(0x9eeaff, 0x07101c, 1.55));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.3);
  keyLight.position.set(5, 8, 6);
  scene.add(keyLight);
  const roomLight = new THREE.PointLight(0xffd36d, 18, 8, 1.6);
  roomLight.position.set(1.45, 2.75, 1.25);
  scene.add(roomLight);

  const materials = {
    floor: new THREE.MeshStandardMaterial({ color: 0x0e2633, metalness: 0.08, roughness: 0.76 }),
    wall: new THREE.MeshStandardMaterial({ color: 0x173c47, metalness: 0.02, roughness: 0.82 }),
    trim: new THREE.MeshStandardMaterial({ color: 0x65e8ae, emissive: 0x173f37, emissiveIntensity: 0.45, metalness: 0.2, roughness: 0.42 }),
    cyan: new THREE.MeshStandardMaterial({ color: 0x63d8ff, emissive: 0x123f50, emissiveIntensity: 0.7, metalness: 0.25, roughness: 0.38 }),
    orange: new THREE.MeshStandardMaterial({ color: 0xffae5e, emissive: 0x5c2710, emissiveIntensity: 0.7, metalness: 0.18, roughness: 0.42 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x102033, metalness: 0.38, roughness: 0.45 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0x63d8ff, transparent: true, opacity: 0.22, transmission: 0.25, roughness: 0.12, metalness: 0.05, side: THREE.DoubleSide }),
    zone: new THREE.MeshBasicMaterial({ color: 0xffd45c, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false }),
  };

  const addBox = (parent, size, position, material, edgeColor = 0x4b8090) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
    mesh.position.set(...position);
    parent.add(mesh);
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(mesh.geometry),
      new THREE.LineBasicMaterial({ color: edgeColor, transparent: true, opacity: 0.7 }),
    );
    mesh.add(edges);
    return mesh;
  };

  addBox(baseGroup, [8, 0.08, 6], [0, -0.04, 0], materials.floor, 0x2e6d7f);
  const grid = new THREE.GridHelper(12, 24, 0x3fa6c2, 0x173e50);
  grid.position.y = 0.015;
  baseGroup.add(grid);

  // Back wall with a correctly sized 1 m × 2.15 m door opening.
  addBox(baseGroup, [1.8, 3.2, 0.1], [-3.1, 1.6, -3], materials.wall);
  addBox(baseGroup, [5.2, 3.2, 0.1], [1.4, 1.6, -3], materials.wall);
  addBox(baseGroup, [1, 1.05, 0.1], [-1.7, 2.675, -3], materials.wall);
  const door = addBox(baseGroup, [0.96, 2.12, 0.07], [-1.7, 1.06, -2.93], materials.dark, 0xffae5e);
  const handle = new THREE.Mesh(new THREE.SphereGeometry(0.045, 14, 10), materials.trim);
  handle.position.set(0.34, 0, 0.06);
  door.add(handle);

  // Left wall with a 1.8 m × 1.2 m glazed opening and real frame depth.
  addBox(baseGroup, [0.1, 3.2, 2.75], [-4, 1.6, -1.625], materials.wall);
  addBox(baseGroup, [0.1, 3.2, 1.45], [-4, 1.6, 2.275], materials.wall);
  addBox(baseGroup, [0.1, 1.05, 1.8], [-4, 0.525, 0.65], materials.wall);
  addBox(baseGroup, [0.1, 0.95, 1.8], [-4, 2.725, 0.65], materials.wall);
  addBox(baseGroup, [0.035, 1.18, 1.76], [-3.93, 1.65, 0.65], materials.glass, 0x63d8ff);
  addBox(baseGroup, [0.09, 1.24, 0.055], [-3.88, 1.65, 0.65], materials.cyan, 0x63d8ff);
  addBox(baseGroup, [0.09, 0.055, 1.82], [-3.88, 1.65, 0.65], materials.cyan, 0x63d8ff);

  // Low table: 1.20 m × 0.70 m × 0.45 m, matching the inspector.
  const table = new THREE.Group();
  table.position.set(-0.25, 0, 0.45);
  addBox(table, [1.2, 0.12, 0.7], [0, 0.39, 0], materials.cyan, 0x9eeaff);
  for (const x of [-0.48, 0.48]) {
    for (const z of [-0.23, 0.23]) addBox(table, [0.08, 0.36, 0.08], [x, 0.18, z], materials.dark, 0x63d8ff);
  }
  baseGroup.add(table);

  const fixture = new THREE.Group();
  fixture.position.set(1.45, 2.82, 1.25);
  const shade = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.34, 0.28, 24, 1, true), materials.orange);
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.11, 20, 14), new THREE.MeshBasicMaterial({ color: 0xffefaf }));
  const stem = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.025, 0.38, 10), materials.dark);
  stem.position.y = 0.33;
  bulb.position.y = -0.15;
  fixture.add(stem, shade, bulb);
  baseGroup.add(fixture);

  const zone = new THREE.Mesh(new THREE.BoxGeometry(3, 0.045, 2.2), materials.zone);
  zone.position.set(1.45, 0.06, 1.25);
  baseGroup.add(zone);
  const zoneEdges = new THREE.LineSegments(
    new THREE.EdgesGeometry(zone.geometry),
    new THREE.LineBasicMaterial({ color: 0xffd45c, transparent: true, opacity: 0.95 }),
  );
  zone.add(zoneEdges);

  const fixedCamera = new THREE.PerspectiveCamera(58, 16 / 9, 0.18, 4.8);
  fixedCamera.position.set(3.25, 2.48, -2.66);
  fixedCamera.lookAt(new THREE.Vector3(0.5, 1.0, 0.55));
  fixedCamera.updateProjectionMatrix();
  fixedCamera.updateMatrixWorld();
  const cameraHelper = new THREE.CameraHelper(fixedCamera);
  cameraHelper.material.transparent = true;
  cameraHelper.material.opacity = 0.58;
  baseGroup.add(cameraHelper);
  const cameraModel = new THREE.Group();
  cameraModel.position.copy(fixedCamera.position);
  cameraModel.quaternion.copy(fixedCamera.quaternion);
  addBox(cameraModel, [0.42, 0.25, 0.3], [0, 0, 0], materials.dark, 0x65e8ae);
  const lens = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.12, 0.18, 18), materials.trim);
  lens.rotation.x = Math.PI / 2;
  lens.position.z = -0.22;
  cameraModel.add(lens);
  baseGroup.add(cameraModel);

  const selection = new THREE.Box3Helper(new THREE.Box3().setFromObject(table), 0xffae5e);
  layoutGroup.add(selection);
  const gizmoOrigin = new THREE.Vector3(-0.25, 0.58, 0.45);
  layoutGroup.add(
    new THREE.ArrowHelper(new THREE.Vector3(1, 0, 0), gizmoOrigin, 1.25, 0xf46874, 0.18, 0.1),
    new THREE.ArrowHelper(new THREE.Vector3(0, 1, 0), gizmoOrigin, 1.25, 0x65e8ae, 0.18, 0.1),
    new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1), gizmoOrigin, 1.25, 0x5a96ff, 0.18, 0.1),
  );

  const pathPoints = [
    new THREE.Vector3(-2.5, 0.12, 1.9),
    new THREE.Vector3(2.0, 0.12, 1.5),
    new THREE.Vector3(2.5, 0.12, -1.45),
  ];
  const pathCurve = new THREE.CatmullRomCurve3(pathPoints);
  pathGroup.add(new THREE.Mesh(new THREE.TubeGeometry(pathCurve, 48, 0.035, 8, false), materials.orange));
  pathPoints.forEach((point, index) => {
    const marker = new THREE.Mesh(new THREE.SphereGeometry(0.16, 18, 12), materials.orange);
    marker.position.copy(point).setY(0.18);
    pathGroup.add(marker);
    const gazeDirection = [
      new THREE.Vector3(0.2, 0.15, -1),
      new THREE.Vector3(1, 0.1, -0.3),
      new THREE.Vector3(-0.15, 0.1, -1),
    ][index].normalize();
    pathGroup.add(new THREE.ArrowHelper(gazeDirection, point.clone().setY(0.35), 1.05, 0x63d8ff, 0.16, 0.08));
  });
  for (let index = 1; index < 12; index += 1) {
    const sample = pathCurve.getPoint(index / 12);
    const diamond = new THREE.Mesh(new THREE.OctahedronGeometry(0.065, 0), index < 6 ? materials.cyan : materials.orange);
    diamond.position.copy(sample).setY(0.16);
    pathGroup.add(diamond);
  }

  const addLimb = (parent, start, end, radius, material) => {
    const vector = end.clone().sub(start);
    const limb = new THREE.Mesh(new THREE.CylinderGeometry(radius, radius, vector.length(), 10), material);
    limb.position.copy(start).add(end).multiplyScalar(0.5);
    limb.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), vector.normalize());
    parent.add(limb);
  };
  const person = new THREE.Group();
  person.position.set(0.55, 0, 0.55);
  const personMaterial = new THREE.MeshStandardMaterial({ color: 0x63d8ff, emissive: 0x176078, emissiveIntensity: 1.2, roughness: 0.3 });
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.15, 20, 14), personMaterial);
  head.position.y = 1.72;
  person.add(head);
  addLimb(person, new THREE.Vector3(0, 1.5, 0), new THREE.Vector3(0, 0.78, 0), 0.085, personMaterial);
  addLimb(person, new THREE.Vector3(0, 1.32, 0), new THREE.Vector3(-0.38, 0.88, 0.08), 0.045, personMaterial);
  addLimb(person, new THREE.Vector3(0, 1.32, 0), new THREE.Vector3(0.38, 0.94, -0.06), 0.045, personMaterial);
  addLimb(person, new THREE.Vector3(0, 0.78, 0), new THREE.Vector3(-0.24, 0.05, 0.08), 0.06, personMaterial);
  addLimb(person, new THREE.Vector3(0, 0.78, 0), new THREE.Vector3(0.26, 0.05, -0.08), 0.06, personMaterial);
  runtimeGroup.add(person);
  const trackingRing = new THREE.Mesh(
    new THREE.TorusGeometry(0.42, 0.025, 8, 42),
    new THREE.MeshBasicMaterial({ color: 0x63d8ff, transparent: true, opacity: 0.9 }),
  );
  trackingRing.rotation.x = Math.PI / 2;
  trackingRing.position.set(0.55, 0.04, 0.55);
  runtimeGroup.add(trackingRing);

  const anchors = new Map([
    [host.querySelector(".camera-chip"), fixedCamera.position.clone().add(new THREE.Vector3(0, 0.25, 0))],
    [host.querySelector(".object-chip"), new THREE.Vector3(-0.25, 0.75, 0.45)],
    [host.querySelector(".zone-chip"), new THREE.Vector3(1.45, 2.95, 1.25)],
    [host.querySelector(".path-chip"), pathPoints[1].clone().setY(0.55)],
    [host.querySelector(".track-chip"), new THREE.Vector3(0.55, 2.05, 0.55)],
  ]);

  const positionCamera = () => {
    camera.position.setFromSpherical(orbit).add(target);
    camera.lookAt(target);
  };

  const updateLabels = () => {
    const bounds = canvas.getBoundingClientRect();
    anchors.forEach((anchor, element) => {
      if (!element) return;
      const projected = anchor.clone().project(camera);
      const x = THREE.MathUtils.clamp((projected.x * 0.5 + 0.5) * bounds.width, 72, bounds.width - 72);
      const y = THREE.MathUtils.clamp((-projected.y * 0.5 + 0.5) * bounds.height, 42, bounds.height - 30);
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
      element.classList.toggle("behind-camera", projected.z < -1 || projected.z > 1);
    });
  };

  const render = () => {
    positionCamera();
    renderer.render(scene, camera);
    updateLabels();
  };

  const resize = () => {
    const width = Math.max(host.clientWidth, 1);
    const height = Math.max(host.clientHeight, 1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    render();
  };

  let activePointer = null;
  let previousX = 0;
  let previousY = 0;
  canvas.addEventListener("pointerdown", (event) => {
    activePointer = event.pointerId;
    previousX = event.clientX;
    previousY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
    canvas.classList.add("is-orbiting");
  });
  canvas.addEventListener("pointermove", (event) => {
    if (event.pointerId !== activePointer) return;
    orbit.theta -= (event.clientX - previousX) * 0.006;
    orbit.phi = THREE.MathUtils.clamp(orbit.phi + (event.clientY - previousY) * 0.006, 0.35, 1.42);
    previousX = event.clientX;
    previousY = event.clientY;
    render();
  });
  const releasePointer = (event) => {
    if (event.pointerId !== activePointer) return;
    activePointer = null;
    canvas.classList.remove("is-orbiting");
  };
  canvas.addEventListener("pointerup", releasePointer);
  canvas.addEventListener("pointercancel", releasePointer);
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    orbit.radius = THREE.MathUtils.clamp(orbit.radius + event.deltaY * 0.008, 7.4, 15.5);
    render();
  }, { passive: false });

  new ResizeObserver(resize).observe(host);
  resize();

  return {
    setMode(mode) {
      layoutGroup.visible = mode === "layout";
      pathGroup.visible = mode === "path";
      runtimeGroup.visible = mode === "runtime";
      cameraHelper.visible = mode !== "layout";
      const readout = host.querySelector("[data-viewport-readout]");
      if (readout) {
        readout.textContent = {
          layout: "SELECT · LOW TABLE · 1.20 × 0.70 × 0.45 M",
          path: "PATH · 3 KEYFRAMES · 2.00 S",
          runtime: "LIVE · TRACK 7 · LIVING OCCUPANCY 1",
        }[mode];
      }
      render();
    },
  };
};

const createStaticThreeScene = (canvas, configure) => {
  if (!canvas) return;
  try {
    const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, canvas });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    const scene = new THREE.Scene();
    const camera = configure(scene);
    const render = () => renderer.render(scene, camera);
    const resize = () => {
      const width = Math.max(canvas.clientWidth, 1);
      const height = Math.max(canvas.clientHeight, 1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.updateProjectionMatrix();
      render();
    };
    new ResizeObserver(resize).observe(canvas);
    resize();
  } catch (error) {
    console.error("Unable to initialize a guide WebGL diagram", error);
    canvas.hidden = true;
  }
};

createStaticThreeScene(document.querySelector("[data-world-canvas]"), (scene) => {
  scene.fog = new THREE.FogExp2(0x07101c, 0.045);
  scene.add(new THREE.HemisphereLight(0xa9ecff, 0x07101c, 2.2));
  const light = new THREE.DirectionalLight(0xffffff, 2.4);
  light.position.set(5, 8, 6);
  scene.add(light);
  const grid = new THREE.GridHelper(11, 22, 0x4ac4e7, 0x174355);
  scene.add(grid);
  const authored = new THREE.MeshStandardMaterial({ color: 0x63d8ff, emissive: 0x113c4d, emissiveIntensity: 0.8, roughness: 0.38 });
  const reconstructed = new THREE.MeshStandardMaterial({ color: 0x67e8ae, emissive: 0x123d31, emissiveIntensity: 0.65, transparent: true, opacity: 0.68, roughness: 0.5 });
  const dynamic = new THREE.MeshStandardMaterial({ color: 0xffae5e, emissive: 0x54230d, emissiveIntensity: 0.8, roughness: 0.42 });
  const box = (size, position, material) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
    mesh.position.set(...position);
    scene.add(mesh);
    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(mesh.geometry), new THREE.LineBasicMaterial({ color: material.color, transparent: true, opacity: 0.9 })));
    return mesh;
  };
  box([3.2, 1.5, 2.2], [-1.6, 0.75, 0.25], reconstructed);
  box([2.5, 2.7, 2], [1.55, 1.35, -0.7], reconstructed);
  const sheet = box([3.8, 0.05, 2.4], [0, 1.75, 0.25], authored);
  sheet.material.transparent = true;
  sheet.material.opacity = 0.58;
  const doorPivot = new THREE.Group();
  doorPivot.position.set(-0.15, 0, 1.35);
  const door = new THREE.Mesh(new THREE.BoxGeometry(0.08, 1.85, 0.92), dynamic);
  door.position.set(0, 0.925, 0.46);
  doorPivot.rotation.y = -0.7;
  doorPivot.add(door);
  scene.add(doorPivot);
  const zone = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.05, 1.4), new THREE.MeshBasicMaterial({ color: 0x63d8ff, transparent: true, opacity: 0.2 }));
  zone.position.set(1.65, 0.08, 1.45);
  scene.add(zone, new THREE.AxesHelper(1.5));
  const fixedCamera = new THREE.PerspectiveCamera(52, 16 / 9, 0.2, 4.2);
  fixedCamera.position.set(-3.3, 2.8, -2.5);
  fixedCamera.lookAt(0, 1, 0);
  fixedCamera.updateProjectionMatrix();
  fixedCamera.updateMatrixWorld();
  scene.add(new THREE.CameraHelper(fixedCamera));
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 50);
  camera.position.set(7.4, 6.2, 7.8);
  camera.lookAt(0, 1, 0);
  return camera;
});

createStaticThreeScene(document.querySelector("[data-principle-canvas]"), (scene) => {
  scene.background = new THREE.Color(0x0b1422);
  scene.add(new THREE.HemisphereLight(0xa9ecff, 0x07101c, 1.8));
  const grid = new THREE.GridHelper(10, 20, 0x347d93, 0x173848);
  scene.add(grid, new THREE.AxesHelper(4.2));
  const levels = [
    [0.65, 0x63d8ff, -0.35],
    [1.85, 0xffae5e, 0.25],
    [3.05, 0x67e8ae, -0.2],
  ];
  levels.forEach(([height, color, rotation]) => {
    const surface = new THREE.Mesh(
      new THREE.BoxGeometry(4.4, 0.055, 2.6),
      new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.24 }),
    );
    surface.position.set(0, height, 0);
    surface.rotation.y = rotation;
    surface.add(new THREE.LineSegments(new THREE.EdgesGeometry(surface.geometry), new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.95 })));
    scene.add(surface);
  });
  const camera = new THREE.PerspectiveCamera(36, 1, 0.1, 50);
  camera.position.set(7.5, 5.7, 8.2);
  camera.lookAt(0, 1.65, 0);
  return camera;
});

const editorWindow = document.querySelector(".editor-window");
const editorScene = document.querySelector("#editor-scene");
let editorThreeScene = null;
try {
  editorThreeScene = createEditorThreeScene(editorScene);
} catch (error) {
  console.error("Unable to initialize the editor WebGL scene", error);
  if (editorScene) {
    editorScene.querySelector("[data-editor-canvas]")?.setAttribute("hidden", "");
    const fallback = editorScene.querySelector("[data-webgl-fallback]");
    if (fallback) {
      fallback.hidden = false;
      fallback.querySelector("span").textContent =
        "The 3D renderer could not initialize. The inspector remains usable.";
    }
  }
  window.__lumenEditorWebglError = String(error?.stack || error);
}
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
  editorThreeScene?.setMode(view);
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

editorThreeScene?.setMode("layout");

const runTabs = [...document.querySelectorAll("[data-run-stage]")];
const runPanels = [...document.querySelectorAll("[data-run-panel]")];
const runChecks = [...document.querySelectorAll("[data-run-check]")];
const runProgress = document.querySelector("[data-run-progress]");
const runProgressLabel = document.querySelector("[data-run-progress-label]");
const runStorageKey = "lumensight-local-runbook-v2";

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
  const total = runChecks.length;
  if (runProgress) runProgress.style.width = `${total ? (count / total) * 100 : 0}%`;
  if (runProgressLabel) runProgressLabel.textContent = `${count} / ${total} complete`;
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
