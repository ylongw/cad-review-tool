/** Interactive Three.js 3D CAD Viewport with exact mm coordinates, 3D surface pins, distance ruler & part tree. */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { $, fmtNum } from "./api.js";

/**
 * Coordinate convention:
 * - Three.js world uses +Y up, 1.0 unit = 1.0 mm.
 * - CAD models (STEP/STL/build123d) use +Z up, 1.0 unit = 1.0 mm.
 * - Forward mapping (CAD -> Three.js): (x, y, z)_cad -> (x, z, -y)_three  (i.e. Rot_X(-90°))
 * - Inverse mapping (Three.js -> CAD): (x, y, z)_three -> (x, -z, y)_cad
 */
export function threeToCad(vec) {
  return [round2(vec.x), round2(-vec.z), round2(vec.y)];
}

export function cadToThree(arr) {
  return new THREE.Vector3(Number(arr[0]) || 0, Number(arr[2]) || 0, -(Number(arr[1]) || 0));
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

export class CadViewer3D {
  constructor({ hostEl, overlayEl, stageEl, onPickPin, onMeasureUpdate, onSelectNotePin, onPartsReady, onBoundsReady }) {
    this.hostEl = hostEl;
    this.overlayEl = overlayEl;
    this.stageEl = stageEl;
    this.onPickPin = onPickPin;
    this.onMeasureUpdate = onMeasureUpdate;
    this.onSelectNotePin = onSelectNotePin;
    this.onPartsReady = onPartsReady;
    this.onBoundsReady = onBoundsReady;

    this.mode = "orbit"; // "orbit" | "pin" | "measure"
    this.showEdges = true;
    this.xrayMode = false;
    this.wireMode = false;
    this.showGrid = true;
    this.showPins = true;

    this.modelRoot = null;
    this.pickableMeshes = [];
    this.partEntries = [];
    this.edgeLines = [];
    this.savedNotes = [];
    this.activeNoteId = null;
    this.draftPin = null;

    this.measurePts = [];
    this.measureGroup = new THREE.Group();
    this.pin3DGroup = new THREE.Group();
    this.pinHtmlNodes = new Map();
    this.draftHtmlNode = null;
    this.measureHtmlNodes = [];

    this.modelBox = new THREE.Box3();
    this.modelCenter = new THREE.Vector3();
    this.modelRadius = 60;

    this._flyAnim = null;
    this._pointerDownInfo = null;
    this._raycaster = new THREE.Raycaster();
    this._ndc = new THREE.Vector2();
    this._tmpProj = new THREE.Vector3();

    this._initScene();
    this._bindEvents();
    this._animate();
  }

  _initScene() {
    this.scene = new THREE.Scene();

    const w = Math.max(1, this.hostEl.clientWidth);
    const h = Math.max(1, this.hostEl.clientHeight);
    this.camera = new THREE.PerspectiveCamera(38, w / h, 0.2, 20000);
    this.camera.position.set(160, 130, 180);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.hostEl.appendChild(this.renderer.domElement);

    // Studio PBR environment lighting (works offline!)
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight(0xffffff, 0x3b4454, 0.85);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.35);
    key.position.set(180, 260, 220);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xc7dcff, 0.55);
    rim.position.set(-200, 120, -180);
    this.scene.add(rim);

    // Millimeter ground grid (centered under model) + true CAD origin XYZ axes at (0,0,0)
    this.gridGroup = new THREE.Group();
    this.gridHelper = new THREE.GridHelper(300, 30, 0x4b6382, 0x334155);
    this.gridHelper.material.transparent = true;
    this.gridHelper.material.opacity = 0.28;
    this.gridGroup.add(this.gridHelper);

    // CAD XYZ Axes at true origin (0,0,0): X=Red, Y_cad=Green along -Z_three, Z_cad=Blue along +Y_three
    this.axesGroup = new THREE.Group();
    const axisLen = 40;
    const makeAxis = (toVec, color) => {
      const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), toVec]);
      return new THREE.Line(g, new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.85 }));
    };
    this.axesGroup.add(makeAxis(new THREE.Vector3(axisLen, 0, 0), 0xef4444));   // +X CAD
    this.axesGroup.add(makeAxis(new THREE.Vector3(0, 0, -axisLen), 0x22c55e));  // +Y CAD
    this.axesGroup.add(makeAxis(new THREE.Vector3(0, axisLen, 0), 0x3b82f6));   // +Z CAD
    this.scene.add(this.axesGroup);
    this.scene.add(this.gridGroup);

    this.scene.add(this.pin3DGroup);
    this.scene.add(this.measureGroup);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.78;
    this.controls.panSpeed = 0.85;
    this.controls.zoomSpeed = 1.05;
    this.controls.maxDistance = 8000;
    this.controls.minDistance = 2;

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.hostEl);
  }

  resize() {
    const w = Math.max(1, this.hostEl.clientWidth);
    const h = Math.max(1, this.hostEl.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  setTheme(scheme) {
    const isDark = scheme === "dark";
    if (this.gridHelper) {
      this.gridHelper.material.opacity = isDark ? 0.24 : 0.2;
    }
  }

  setMode(mode) {
    this.mode = mode;
    this.stageEl.classList.remove("mode-orbit", "mode-pin", "mode-measure");
    this.stageEl.classList.add(`mode-${mode}`);
    const hint = $("stageModeHint");
    if (mode === "pin") {
      hint.hidden = false;
      hint.textContent = "📍 3D 标记模式：单指轻点模型表面落点记录三维坐标（拖动仍可自由旋转视角）";
    } else if (mode === "measure") {
      hint.hidden = false;
      hint.textContent = "📏 两点测距模式：依次轻点模型上两个点，自动计算毫米间距（Esc 清除）";
    } else {
      hint.hidden = true;
    }
  }

  _bindEvents() {
    const dom = this.renderer.domElement;

    dom.addEventListener("pointerdown", (e) => {
      if (!e.isPrimary) {
        this._pointerDownInfo = null;
        return;
      }
      this._flyAnim = null;
      this._pointerDownInfo = {
        id: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        t: performance.now(),
        button: e.button,
      };
    });

    dom.addEventListener("pointermove", (e) => {
      // Live hover coordinate preview on fine pointer (mouse/trackpad)
      if (e.pointerType === "mouse" && this.pickableMeshes.length) {
        const hit = this._raycastClient(e.clientX, e.clientY);
        const hud = $("coordHud");
        if (hit) {
          const cad = threeToCad(hit.point);
          hud.hidden = false;
          $("coordHudXYZ").textContent = `X ${fmtNum(cad[0], 1)} · Y ${fmtNum(cad[1], 1)} · Z ${fmtNum(cad[2], 1)} mm`;
          $("coordHudPart").textContent = this._resolvePartName(hit.object);
        } else if (!this.draftPin) {
          hud.hidden = true;
        }
      }
    });

    dom.addEventListener("pointerup", (e) => {
      const info = this._pointerDownInfo;
      this._pointerDownInfo = null;
      if (!info || info.id !== e.pointerId || info.button !== 0) return;

      const distPx = Math.hypot(e.clientX - info.x, e.clientY - info.y);
      const dt = performance.now() - info.t;
      // Touch-safe tap discrimination: short tap (< 9px, < 480ms) picks 3D point; drag orbits normally!
      if (distPx > 9 || dt > 480) return;
      if (this.mode === "orbit") return;

      const hit = this._raycastClient(e.clientX, e.clientY);
      if (!hit) return;

      if (this.mode === "pin") {
        const pin = this._makePinPayloadFromHit(hit);
        this.setDraftPin(pin);
        this.onPickPin?.(pin);
      } else if (this.mode === "measure") {
        this._handleMeasureHit(hit);
      }
    });
  }

  _raycastClient(clientX, clientY) {
    if (!this.pickableMeshes.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this._ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
    this._ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
    this._raycaster.setFromCamera(this._ndc, this.camera);
    const visibleTargets = this.pickableMeshes.filter((m) => m.visible);
    const hits = this._raycaster.intersectObjects(visibleTargets, false);
    return hits.length ? hits[0] : null;
  }

  _resolvePartName(mesh) {
    if (mesh.userData && mesh.userData.cadPartName) return mesh.userData.cadPartName;
    let cur = mesh;
    while (cur) {
      if (cur.name && !cur.name.startsWith("Mesh") && cur !== this.modelRoot) return cur.name;
      cur = cur.parent;
    }
    return "";
  }

  _makePinPayloadFromHit(hit) {
    const pos = threeToCad(hit.point);
    let normal = null;
    if (hit.face && hit.face.normal) {
      const nWorld = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
      normal = [round3(nWorld.x), round3(-nWorld.z), round3(nWorld.y)];
    }
    const part = this._resolvePartName(hit.object);
    const cam = {
      pos: [round2(this.camera.position.x), round2(this.camera.position.y), round2(this.camera.position.z)],
      target: [round2(this.controls.target.x), round2(this.controls.target.y), round2(this.controls.target.z)],
    };
    const hud = $("coordHud");
    hud.hidden = false;
    $("coordHudXYZ").textContent = `X ${fmtNum(pos[0], 2)} · Y ${fmtNum(pos[1], 2)} · Z ${fmtNum(pos[2], 2)} mm`;
    $("coordHudPart").textContent = part;
    return { pos, normal, part, camera: cam };
  }

  _handleMeasureHit(hit) {
    if (this.measurePts.length >= 2) {
      this.clearMeasure();
    }
    const cadPt = threeToCad(hit.point);
    this.measurePts.push({ three: hit.point.clone(), cad: cadPt, part: this._resolvePartName(hit.object) });
    this._rebuildMeasureVisuals();

    if (this.measurePts.length === 2) {
      const p1 = this.measurePts[0].cad;
      const p2 = this.measurePts[1].cad;
      const dx = round2(p2[0] - p1[0]);
      const dy = round2(p2[1] - p1[1]);
      const dz = round2(p2[2] - p1[2]);
      const dist = round2(Math.hypot(dx, dy, dz));
      const midCad = [round2((p1[0] + p2[0]) / 2), round2((p1[1] + p2[1]) / 2), round2((p1[2] + p2[2]) / 2)];
      const cam = {
        pos: [round2(this.camera.position.x), round2(this.camera.position.y), round2(this.camera.position.z)],
        target: [round2(this.controls.target.x), round2(this.controls.target.y), round2(this.controls.target.z)],
      };
      const measurePin = {
        pos: midCad,
        part: this.measurePts[1].part || this.measurePts[0].part,
        camera: cam,
        measure: { p1, p2, delta: [dx, dy, dz], dist },
      };
      this.onMeasureUpdate?.(measurePin);
    }
  }

  clearMeasure() {
    this.measurePts = [];
    this._clearGroup(this.measureGroup);
    this.measureHtmlNodes.forEach((n) => n.remove());
    this.measureHtmlNodes = [];
  }

  _rebuildMeasureVisuals() {
    this._clearGroup(this.measureGroup);
    this.measureHtmlNodes.forEach((n) => n.remove());
    this.measureHtmlNodes = [];

    const dotR = Math.max(0.6, this.modelRadius * 0.012);
    const dotGeo = new THREE.SphereGeometry(dotR, 14, 14);
    const dotMat = new THREE.MeshBasicMaterial({ color: 0xfbbf24, depthTest: false });

    this.measurePts.forEach((pt, i) => {
      const s = new THREE.Mesh(dotGeo, dotMat);
      s.position.copy(pt.three);
      s.renderOrder = 20;
      this.measureGroup.add(s);

      const badge = document.createElement("div");
      badge.className = "pin-marker measure-pt";
      badge.textContent = `P${i + 1}`;
      badge.dataset.threePos = JSON.stringify([pt.three.x, pt.three.y, pt.three.z]);
      this.overlayEl.appendChild(badge);
      this.measureHtmlNodes.push(badge);
    });

    if (this.measurePts.length === 2) {
      const a = this.measurePts[0].three;
      const b = this.measurePts[1].three;
      const lineGeo = new THREE.BufferGeometry().setFromPoints([a, b]);
      const lineMat = new THREE.LineBasicMaterial({ color: 0xfbbf24, depthTest: false });
      const line = new THREE.Line(lineGeo, lineMat);
      line.renderOrder = 19;
      this.measureGroup.add(line);

      const dist = a.distanceTo(b);
      const mid = a.clone().add(b).multiplyScalar(0.5);
      const pill = document.createElement("div");
      pill.className = "measure-pill-overlay";
      pill.textContent = `📏 ${dist.toFixed(2)} mm`;
      pill.dataset.threePos = JSON.stringify([mid.x, mid.y, mid.z]);
      this.overlayEl.appendChild(pill);
      this.measureHtmlNodes.push(pill);
    }
  }

  _clearGroup(group) {
    while (group.children.length) {
      const c = group.children.pop();
      c.geometry?.dispose?.();
      if (Array.isArray(c.material)) c.material.forEach((m) => m.dispose?.());
      else c.material?.dispose?.();
    }
  }

  async loadModel(url, expectedFormat) {
    this.clearModel();
    const res = await fetch(url);
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `加载失败 (HTTP ${res.status})`);
    }
    const fmt = (res.headers.get("X-Model-Format") || expectedFormat || "glb").toLowerCase();
    const buf = await res.arrayBuffer();

    const container = new THREE.Group();
    container.name = "cad_model_root";

    let gltfParser = null;
    if (fmt === "stl") {
      const loader = new STLLoader();
      const geo = loader.parse(buf);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0x6b7c93,
        roughness: 0.44,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = "stl_body";
      // STL is +Z up in mm -> rotate -90° around X so Three.js +Y up == CAD +Z up!
      const rotWrap = new THREE.Group();
      rotWrap.rotation.x = -Math.PI / 2;
      rotWrap.add(mesh);
      container.add(rotWrap);
    } else {
      const loader = new GLTFLoader();
      const gltf = await loader.parseAsync(buf, "");
      gltfParser = gltf.parser || null;
      const root = gltf.scene;
      // Detect meter-scaled glTF (standard glTF 2.0 & `cad` export: scale 0.001 -> maxDim < 3.0 m)
      root.updateMatrixWorld(true);
      const rawBox = new THREE.Box3().setFromObject(root);
      const rawSize = rawBox.getSize(new THREE.Vector3());
      const maxRaw = Math.max(rawSize.x, rawSize.y, rawSize.z);
      if (maxRaw > 0 && maxRaw < 5.0) {
        root.scale.multiplyScalar(1000.0);
      }
      container.add(root);
    }

    container.updateMatrixWorld(true);
    this.modelRoot = container;
    this.scene.add(container);

    // Index all meshes, restore original unsanitized glTF part names (with `/`), and add crisp CAD edge lines!
    let idx = 0;
    container.traverse((obj) => {
      if (!obj.isMesh) return;
      idx += 1;
      let rawName = "";
      if (gltfParser && gltfParser.associations && gltfParser.json) {
        const assoc = gltfParser.associations.get(obj) || gltfParser.associations.get(obj.parent);
        if (assoc) {
          if (typeof assoc.nodes === "number") {
            rawName = gltfParser.json.nodes?.[assoc.nodes]?.name || "";
          }
          if (!rawName && typeof assoc.meshes === "number") {
            rawName = gltfParser.json.meshes?.[assoc.meshes]?.name || "";
          }
        }
      }
      const cleanName = (rawName || obj.name || obj.parent?.name || `part_${idx}`).replace(/^\//, "");
      obj.userData.cadPartName = cleanName;
      obj.userData.partIndex = idx;

      // Clone material so per-part shading/X-Ray toggles never conflict
      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map((m) => m.clone());
      } else if (obj.material) {
        obj.material = obj.material.clone();
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        if (!m) return;
        m.userData.origOpacity = m.opacity;
        m.userData.origTransparent = m.transparent;
        m.userData.origDepthWrite = m.depthWrite;
      });

      this.pickableMeshes.push(obj);
      this.partEntries.push({ id: `p${idx}`, name: cleanName, mesh: obj, visible: true });

      // Crisp CAD silhouette/crease edges (threshold 28° -> clean sharp edges without mesh clutter)
      try {
        const edgesGeo = new THREE.EdgesGeometry(obj.geometry, 28);
        const edgesMat = new THREE.LineBasicMaterial({
          color: 0x0f172a,
          transparent: true,
          opacity: 0.28,
        });
        const segs = new THREE.LineSegments(edgesGeo, edgesMat);
        segs.visible = this.showEdges;
        segs.raycast = () => {}; // Never intercept raycasts!
        obj.add(segs);
        this.edgeLines.push(segs);
      } catch (_) {}
    });

    // Compute exact CAD mm bounding box
    container.updateMatrixWorld(true);
    this.modelBox.setFromObject(container);
    this.modelBox.getCenter(this.modelCenter);
    const size = this.modelBox.getSize(new THREE.Vector3());
    this.modelRadius = Math.max(12, size.length() * 0.5);

    // Reposition ground grid neatly at model bottom Y
    this.gridGroup.position.set(this.modelCenter.x, Math.min(0, this.modelBox.min.y), this.modelCenter.z);
    const gridSpan = Math.max(160, Math.ceil((Math.max(size.x, size.z) * 2.4) / 20) * 20);
    this.gridGroup.remove(this.gridHelper);
    this.gridHelper.geometry.dispose();
    this.gridHelper.material.dispose();
    this.gridHelper = new THREE.GridHelper(gridSpan, Math.max(10, Math.round(gridSpan / 10)), 0x4b6382, 0x334155);
    this.gridHelper.material.transparent = true;
    this.gridHelper.material.opacity = 0.24;
    this.gridGroup.add(this.gridHelper);

    this.applyShadingState();
    this.setCameraPreset("iso", false);

    // CAD bounds: [size_X_cad, size_Y_cad, size_Z_cad] = [size.x, size.z, size.y]
    const cadBounds = [round2(size.x), round2(size.z), round2(size.y)];
    this.onBoundsReady?.(cadBounds);
    this.onPartsReady?.(this.partEntries);
    return { cadBounds, partCount: this.partEntries.length, format: fmt };
  }

  clearModel() {
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((obj) => {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose?.());
        else obj.material?.dispose?.();
      });
      this.modelRoot = null;
    }
    this.pickableMeshes = [];
    this.partEntries = [];
    this.edgeLines = [];
    this.setDraftPin(null);
    this.setSavedNotes([]);
    this.clearMeasure();
    $("coordHud").hidden = true;
  }

  setPartVisible(partId, visible) {
    const entry = this.partEntries.find((p) => p.id === partId);
    if (!entry) return;
    entry.visible = visible;
    entry.mesh.visible = visible;
  }

  isolatePart(partId) {
    this.partEntries.forEach((p) => {
      p.visible = p.id === partId;
      p.mesh.visible = p.visible;
    });
  }

  showAllParts() {
    this.partEntries.forEach((p) => {
      p.visible = true;
      p.mesh.visible = true;
    });
  }

  setEdgesVisible(on) {
    this.showEdges = on;
    this.edgeLines.forEach((l) => (l.visible = on));
  }

  setXray(on) {
    this.xrayMode = on;
    this.applyShadingState();
  }

  setWireframe(on) {
    this.wireMode = on;
    this.applyShadingState();
  }

  setGridVisible(on) {
    this.showGrid = on;
    this.gridGroup.visible = on;
    if (this.axesGroup) this.axesGroup.visible = on;
  }

  setPinsVisible(on) {
    this.showPins = on;
    this.pin3DGroup.visible = on;
    this.overlayEl.hidden = !on;
  }

  applyShadingState() {
    this.pickableMeshes.forEach((mesh) => {
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      mats.forEach((m) => {
        if (!m) return;
        m.wireframe = this.wireMode;
        if (this.xrayMode) {
          m.transparent = true;
          m.opacity = Math.min(m.userData.origOpacity ?? 1, 0.32);
          m.depthWrite = false;
        } else {
          m.transparent = m.userData.origTransparent ?? false;
          m.opacity = m.userData.origOpacity ?? 1;
          m.depthWrite = m.userData.origDepthWrite ?? true;
        }
        m.needsUpdate = true;
      });
    });
  }

  setCameraPreset(preset, animate = true) {
    const c = this.modelCenter.clone();
    const d = this.modelRadius * 2.55;
    let offset;
    switch (preset) {
      case "front":
        // Looking at +Y_cad front face -> Three.js camera at -Z? Wait: +Y_cad is -Z_three, so front face faces -Z_three!
        offset = new THREE.Vector3(0, 0, -d);
        break;
      case "back":
        offset = new THREE.Vector3(0, 0, d);
        break;
      case "right":
        offset = new THREE.Vector3(d, 0, 0);
        break;
      case "left":
        offset = new THREE.Vector3(-d, 0, 0);
        break;
      case "top":
        offset = new THREE.Vector3(0, d, 0.01);
        break;
      case "fit":
      case "iso":
      default:
        offset = new THREE.Vector3(d * 0.68, d * 0.56, -d * 0.68);
        break;
    }
    const targetPos = c.clone().add(offset);
    if (animate) {
      this.flyTo(targetPos, c);
    } else {
      this._flyAnim = null;
      this.camera.position.copy(targetPos);
      this.controls.target.copy(c);
      this.controls.update();
    }
  }

  flyTo(targetCamPos, targetLookAt, durationMs = 380) {
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || durationMs <= 0) {
      this._flyAnim = null;
      this.camera.position.copy(targetCamPos);
      this.controls.target.copy(targetLookAt);
      this.controls.update();
      return;
    }
    this._flyAnim = {
      t0: performance.now(),
      dur: durationMs,
      fromPos: this.camera.position.clone(),
      toPos: targetCamPos.clone(),
      fromTgt: this.controls.target.clone(),
      toTgt: targetLookAt.clone(),
    };
  }

  focusNote(note) {
    this.setActiveNoteId(note?.id || null);
    if (!note?.pin) return;
    if (note.pin.camera?.pos && note.pin.camera?.target) {
      const cp = new THREE.Vector3(...note.pin.camera.pos);
      const ct = new THREE.Vector3(...note.pin.camera.target);
      this.flyTo(cp, ct);
    } else if (Array.isArray(note.pin.pos)) {
      const p3 = cadToThree(note.pin.pos);
      const dir = this.camera.position.clone().sub(this.controls.target).normalize();
      const dist = Math.max(30, this.modelRadius * 1.4);
      this.flyTo(p3.clone().addScaledVector(dir, dist), p3);
    }
  }

  setActiveNoteId(noteId) {
    this.activeNoteId = noteId;
    this.pinHtmlNodes.forEach((el, id) => {
      el.classList.toggle("active", id === noteId);
    });
  }

  setDraftPin(pin) {
    this.draftPin = pin;
    this._rebuildPinVisuals();
  }

  setSavedNotes(notes) {
    this.savedNotes = notes || [];
    this._rebuildPinVisuals();
  }

  _rebuildPinVisuals() {
    this._clearGroup(this.pin3DGroup);
    this.pinHtmlNodes.forEach((el) => el.remove());
    this.pinHtmlNodes.clear();
    if (this.draftHtmlNode) {
      this.draftHtmlNode.remove();
      this.draftHtmlNode = null;
    }

    const rDot = Math.max(0.55, this.modelRadius * 0.011);
    const stemLen = Math.max(2.5, this.modelRadius * 0.055);
    const dotGeo = new THREE.SphereGeometry(rDot, 14, 14);

    const add3DPinStem = (cadPos, cadNormal, colorHex) => {
      const p3 = cadToThree(cadPos);
      const m = new THREE.Mesh(dotGeo, new THREE.MeshBasicMaterial({ color: colorHex, depthTest: false }));
      m.position.copy(p3);
      m.renderOrder = 15;
      this.pin3DGroup.add(m);

      let tip3 = p3.clone();
      if (Array.isArray(cadNormal) && cadNormal.length === 3) {
        const n3 = cadToThree(cadNormal).normalize();
        tip3 = p3.clone().addScaledVector(n3, stemLen);
        const lineGeo = new THREE.BufferGeometry().setFromPoints([p3, tip3]);
        const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: colorHex, depthTest: false }));
        line.renderOrder = 14;
        this.pin3DGroup.add(line);
      }
      return tip3;
    };

    // Saved numbered pins
    this.savedNotes.forEach((n, idx) => {
      if (!n.pin || !Array.isArray(n.pin.pos)) return;
      const isAct = n.id === this.activeNoteId;
      const color = n.resolved ? 0x22c55e : isAct ? 0xf97316 : 0x0d99ff;
      const anchor3 = add3DPinStem(n.pin.pos, n.pin.normal, color);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pin-marker" + (isAct ? " active" : "") + (n.resolved ? " resolved" : "");
      btn.textContent = String(idx + 1);
      btn.title = `#${idx + 1} ${n.text || ""}`;
      btn.setAttribute("aria-label", `查看 3D 批注 #${idx + 1}`);
      btn.dataset.threePos = JSON.stringify([anchor3.x, anchor3.y, anchor3.z]);
      btn.dataset.surfacePos = JSON.stringify(cadToThree(n.pin.pos).toArray());
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.focusNote(n);
        this.onSelectNotePin?.(n);
      });
      this.overlayEl.appendChild(btn);
      this.pinHtmlNodes.set(n.id, btn);
    });

    // Draft pulsing pin
    if (this.draftPin && Array.isArray(this.draftPin.pos)) {
      const anchor3 = add3DPinStem(this.draftPin.pos, this.draftPin.normal, 0x8b5cf6);
      const el = document.createElement("div");
      el.className = "pin-marker draft";
      el.textContent = "+";
      el.dataset.threePos = JSON.stringify([anchor3.x, anchor3.y, anchor3.z]);
      this.overlayEl.appendChild(el);
      this.draftHtmlNode = el;
    }
  }

  _updateOverlayProjections() {
    if (!this.showPins) return;
    const w = this.hostEl.clientWidth;
    const h = this.hostEl.clientHeight;
    if (w <= 0 || h <= 0) return;

    const projectEl = (el) => {
      if (!el || !el.dataset.threePos) return;
      const arr = JSON.parse(el.dataset.threePos);
      this._tmpProj.set(arr[0], arr[1], arr[2]).project(this.camera);
      const behind = this._tmpProj.z > 1.0 || this._tmpProj.z < -1.0;
      el.hidden = behind;
      if (behind) return;
      const x = (this._tmpProj.x * 0.5 + 0.5) * w;
      const y = (-this._tmpProj.y * 0.5 + 0.5) * h;
      el.style.left = `${x.toFixed(1)}px`;
      el.style.top = `${y.toFixed(1)}px`;
    };

    this.pinHtmlNodes.forEach(projectEl);
    if (this.draftHtmlNode) projectEl(this.draftHtmlNode);
    this.measureHtmlNodes.forEach(projectEl);
  }

  _animate() {
    requestAnimationFrame(() => this._animate());

    if (this._flyAnim) {
      const a = this._flyAnim;
      const rawT = Math.min(1, (performance.now() - a.t0) / a.dur);
      const s = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      this.camera.position.lerpVectors(a.fromPos, a.toPos, s);
      this.controls.target.lerpVectors(a.fromTgt, a.toTgt, s);
      if (rawT >= 1) this._flyAnim = null;
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this._updateOverlayProjections();
  }
}
