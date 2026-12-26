import * as THREE from "./vendor/three.module.min.js";

export const createEditorThreeScene = (host) => {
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
  scene.background = new THREE.Color(0x101114);
  scene.fog = new THREE.FogExp2(0x101114, 0.035);

  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 80);
  const target = new THREE.Vector3(0, 1.05, 0);
  const orbit = new THREE.Spherical(11.4, 1.03, 0.78);

  const baseGroup = new THREE.Group();
  const layoutGroup = new THREE.Group();
  const pathGroup = new THREE.Group();
  const runtimeGroup = new THREE.Group();
  scene.add(baseGroup, layoutGroup, pathGroup, runtimeGroup);

  scene.add(new THREE.HemisphereLight(0x9eeaff, 0x101114, 1.55));
  const keyLight = new THREE.DirectionalLight(0xffffff, 2.3);
  keyLight.position.set(5, 8, 6);
  scene.add(keyLight);
  const roomLight = new THREE.PointLight(0xffd36d, 18, 8, 1.6);
  roomLight.position.set(1.45, 2.75, 1.25);
  scene.add(roomLight);

  const materials = {
    floor: new THREE.MeshStandardMaterial({ color: 0x35373e, metalness: 0.08, roughness: 0.76 }),
    wall: new THREE.MeshStandardMaterial({ color: 0x45474d, metalness: 0.02, roughness: 0.82 }),
    trim: new THREE.MeshStandardMaterial({ color: 0x65e8ae, emissive: 0x173f37, emissiveIntensity: 0.45, metalness: 0.2, roughness: 0.42 }),
    cyan: new THREE.MeshStandardMaterial({ color: 0x7cb9d1, emissive: 0x123f50, emissiveIntensity: 0.7, metalness: 0.25, roughness: 0.38 }),
    orange: new THREE.MeshStandardMaterial({ color: 0xffae5e, emissive: 0x5c2710, emissiveIntensity: 0.7, metalness: 0.18, roughness: 0.42 }),
    dark: new THREE.MeshStandardMaterial({ color: 0x102033, metalness: 0.38, roughness: 0.45 }),
    glass: new THREE.MeshPhysicalMaterial({ color: 0x7cb9d1, transparent: true, opacity: 0.22, transmission: 0.25, roughness: 0.12, metalness: 0.05, side: THREE.DoubleSide }),
    zone: new THREE.MeshBasicMaterial({ color: 0xffd45c, transparent: true, opacity: 0.18, side: THREE.DoubleSide, depthWrite: false }),
  };

  const addBox = (parent, size, position, material, edgeColor = 0x737b8a) => {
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
  const grid = new THREE.GridHelper(12, 24, 0x3fa6c2, 0x30343d);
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
  addBox(baseGroup, [0.035, 1.18, 1.76], [-3.93, 1.65, 0.65], materials.glass, 0x7cb9d1);
  addBox(baseGroup, [0.09, 1.24, 0.055], [-3.88, 1.65, 0.65], materials.cyan, 0x7cb9d1);
  addBox(baseGroup, [0.09, 0.055, 1.82], [-3.88, 1.65, 0.65], materials.cyan, 0x7cb9d1);

  // Low table: 1.20 m × 0.70 m × 0.45 m, matching the inspector.
  const table = new THREE.Group();
  table.position.set(-0.25, 0, 0.45);
  addBox(table, [1.2, 0.12, 0.7], [0, 0.39, 0], materials.cyan, 0x9eeaff);
  for (const x of [-0.48, 0.48]) {
    for (const z of [-0.23, 0.23]) addBox(table, [0.08, 0.36, 0.08], [x, 0.18, z], materials.dark, 0x7cb9d1);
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
    pathGroup.add(new THREE.ArrowHelper(gazeDirection, point.clone().setY(0.35), 1.05, 0x7cb9d1, 0.16, 0.08));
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
  const personMaterial = new THREE.MeshStandardMaterial({ color: 0x7cb9d1, emissive: 0x176078, emissiveIntensity: 1.2, roughness: 0.3 });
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
    new THREE.MeshBasicMaterial({ color: 0x7cb9d1, transparent: true, opacity: 0.9 }),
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

  // The initial ResizeObserver delivery paints the selected mode at the measured size.
  let sized = false;
  const render = () => {
    if (!sized) return;
    positionCamera();
    renderer.render(scene, camera);
    updateLabels();
  };

  const resize = () => {
    const width = host.clientWidth;
    const height = host.clientHeight;
    sized = width > 0 && height > 0;
    if (!sized) return;
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.zoom = Math.min(1, camera.aspect / 1.55);
    camera.updateProjectionMatrix();
    render();
  };

  const reset = host.querySelector(".reset-camera");
  reset.hidden = false;
  const zoom = (amount) => {
    orbit.radius = THREE.MathUtils.clamp(orbit.radius + amount, 7.4, 15.5);
  };
  reset.addEventListener("click", () => {
    orbit.set(11.4, 1.03, 0.78);
    render();
  });
  host.addEventListener("keydown", (event) => {
    if (event.target !== host) return;
    switch (event.key) {
      case "ArrowLeft": orbit.theta -= 0.12; break;
      case "ArrowRight": orbit.theta += 0.12; break;
      case "ArrowUp": orbit.phi = Math.max(0.35, orbit.phi - 0.1); break;
      case "ArrowDown": orbit.phi = Math.min(1.42, orbit.phi + 0.1); break;
      case "=":
      case "+": zoom(-0.6); break;
      case "-": zoom(0.6); break;
      default: return;
    }
    event.preventDefault();
    render();
  });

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
    zoom(event.deltaY * 0.008);
    render();
  }, { passive: false });

  new ResizeObserver(resize).observe(host);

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
      if (!canvas.clientWidth) return;
      const width = canvas.clientWidth;
      const height = Math.max(canvas.clientHeight, 1);
      renderer.setSize(width, height, false);
      camera.aspect = width / height;
      camera.zoom = Math.min(1, camera.aspect / 1.18);
      camera.updateProjectionMatrix();
      render();
    };
    new ResizeObserver(resize).observe(canvas);
    return true;
  } catch (error) {
    console.warn("3D preview unavailable", error);
    canvas.hidden = true;
    return false;
  }
};

export const drawWorld = (canvas) => createStaticThreeScene(canvas, (scene) => {
  scene.fog = new THREE.FogExp2(0x101114, 0.045);
  scene.add(new THREE.HemisphereLight(0xa9ecff, 0x101114, 2.2));
  const light = new THREE.DirectionalLight(0xffffff, 2.4);
  light.position.set(5, 8, 6);
  scene.add(light);
  const grid = new THREE.GridHelper(11, 22, 0x4ac4e7, 0x174355);
  scene.add(grid);
  const authored = new THREE.MeshStandardMaterial({ color: 0x7cb9d1, emissive: 0x113c4d, emissiveIntensity: 0.8, roughness: 0.38 });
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
  const zone = new THREE.Mesh(new THREE.BoxGeometry(2.2, 0.05, 1.4), new THREE.MeshBasicMaterial({ color: 0x7cb9d1, transparent: true, opacity: 0.2 }));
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

export const drawElevations = (canvas) => createStaticThreeScene(canvas, (scene) => {
  scene.background = new THREE.Color(0x0b1422);
  scene.add(new THREE.HemisphereLight(0xa9ecff, 0x101114, 1.8));
  const grid = new THREE.GridHelper(10, 20, 0x347d93, 0x173848);
  scene.add(grid, new THREE.AxesHelper(4.2));
  const levels = [
    [0.65, 0x7cb9d1, -0.35],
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
