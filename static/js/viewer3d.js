/** Interactive Three.js 3D CAD Viewport with exact mm coordinates, 3D surface pins, distance ruler & part tree. */

import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { action, element, icon } from "./icons.js";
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
  constructor({ hostEl, overlayEl, stageEl, onPickPin, onMeasureUpdate, onSelectNotePin, onPartsReady, onBoundsReady, onHoverPart, onOrbitInteract }) {
    this.hostEl = hostEl;
    this.overlayEl = overlayEl;
    this.stageEl = stageEl;
    this.onPickPin = onPickPin;
    this.onMeasureUpdate = onMeasureUpdate;
    this.onSelectNotePin = onSelectNotePin;
    this.onPartsReady = onPartsReady;
    this.onBoundsReady = onBoundsReady;
    this.onHoverPart = onHoverPart;
    this.sections = {};
    this.clipPlanes = [];
    this.onOrbitInteract = onOrbitInteract;

    this.mode = "orbit"; // "orbit" | "pin" | "sketch" | "measure"
    this.themeScheme = "light";
    this.showEdges = true;
    this.xrayMode = false;
    this.wireMode = false;
    this.showGrid = true;
    this.showPins = true;

    this.modelRoot = null;
    this.isSliceMode = false;
    this.sliceState = null;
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
    this.perspective = new THREE.PerspectiveCamera(38, w / h, .1, 40000);
    this.tanHalfFov = Math.tan(THREE.MathUtils.degToRad(this.perspective.fov / 2));
    this.orthographic = new THREE.OrthographicCamera(-1, 1, 1, -1, .01, 40000);
    this.camera = this.perspective;
    this.camera.position.set(160, 130, 180);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: "high-performance" });
    this.renderer.localClippingEnabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(w, h);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.hostEl.appendChild(this.renderer.domElement);

    // Studio PBR environment lighting (works offline!)
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.09).texture;
    pmrem.dispose();

    const hemi = new THREE.HemisphereLight(0xffffff, 0x64758e, .72);
    this.scene.add(hemi);
    const key = new THREE.DirectionalLight(0xfffcf7, 1.65);
    key.position.set(180, 260, 220);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xdbe9ff, 1.02);
    rim.position.set(-200, 120, -180);
    this.scene.add(rim);

    // Millimeter ground grid (centered under model) + true CAD origin XYZ axes at (0,0,0)
    this.gridGroup = new THREE.Group();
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
    this.controls.maxDistance = 30000;
    this.controls.minZoom = .02;
    this.controls.maxZoom = 500;
    this.controls.minDistance = 2;
    this.controls.addEventListener("start", () => {
      this._flyAnim = null;
      this.markPreset(null);
      this.onOrbitInteract?.();
    });

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.hostEl);
  }

  resize() {
    const w = Math.max(1, this.hostEl.clientWidth);
    const h = Math.max(1, this.hostEl.clientHeight);
    this._updateProjection(w, h);
    this.renderer.setSize(w, h, false);
  }

  _buildGrid(size) {
    const span = Math.max(10, size.x, size.z);
    this.gridStep = [1, 2, 5, 10, 20, 50, 100, 200, 500].find((n) => span <= n * 26) || 1000;
    const step = this.gridStep;
    const divisions = Math.max(40, Math.min(160, Math.ceil(span * 3 / (10 * step)) * 10));
    this._clearGroup(this.gridGroup);
    for (const spacing of [1, 5]) {
      const grid = new THREE.GridHelper(step * divisions, divisions / spacing, 0xffffff, 0xffffff);
      grid.material.transparent = true;
      grid.material.depthWrite = false;
      grid.material.toneMapped = false;
      this.gridGroup.add(grid);
    }
    const snap = (n) => Math.round(n / (5 * step)) * 5 * step;
    this.gridGroup.position.set(snap(this.modelCenter.x), Math.min(0, this.modelBox.min.y) - .02, snap(this.modelCenter.z));
    this.axesGroup.scale.setScalar(step / 4);
    $("gridStep").textContent = step + " mm";
    this.setTheme(this.themeScheme);
  }

  _drawAxes() {
    if (!this.showGrid) return;
    if (this.lastRotation?.equals(this.camera.quaternion)) return;
    this.lastRotation = this.camera.quaternion.clone();
    const inverse = this.lastRotation.clone().invert();
    const ctx = $("axisCompass").getContext("2d");
    ctx.clearRect(0, 0, 160, 160);
    const colors = this.themeScheme === "dark" ? ["#ec8879", "#61c39e", "#8ab2ff"] : ["#ba4538", "#147f60", "#3469b7"];
    const axes = [[1, 0, 0], [0, 1, 0], [0, 0, 1]].map((axis, index) => ({
      direction: cadToThree(axis).applyQuaternion(inverse), index,
    }));
    ctx.font = "600 25px -apple-system, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 3;
    for (const { direction, index } of axes.sort((a, b) => a.direction.z - b.direction.z)) {
      ctx.strokeStyle = ctx.fillStyle = colors[index];
      ctx.beginPath();
      ctx.moveTo(80 - direction.x * 18, 80 + direction.y * 18);
      ctx.lineTo(80 + direction.x * 45, 80 - direction.y * 45);
      ctx.stroke();
      ctx.fillText("XYZ"[index], 80 + direction.x * 62, 80 - direction.y * 62);
    }
  }

  setTheme(scheme) {
    this.themeScheme = scheme;
    this.lastRotation = null;
    const dark = scheme === "dark";
    this.renderer.toneMappingExposure = dark ? 1.02 : .95;
    if (this.sliceState) {
      this.sliceState.plateMat.opacity = dark ? .26 : .095;
      this.sliceState.bedGrid.material.opacity = dark ? .36 : .15;
    }
    this.gridGroup.children.forEach((grid, index) => {
      grid.material.color.set(dark ? 0x8ea0ba : 0x73849c);
      grid.material.opacity = index ? (dark ? .14 : .11) : (dark ? .07 : .055);
    });
    this.edgeLines.forEach((edge) => {
      edge.material.color.set(dark ? 0x0b1220 : 0x1e293b);
      edge.material.opacity = dark ? .48 : .36;
    });
  }

  setMode(mode) {
    this.mode = mode;
    this.stageEl.classList.remove("mode-orbit", "mode-pin", "mode-sketch", "mode-measure");
    this.stageEl.classList.add(`mode-${mode}`);
    const hint = $("stageModeHint");
    hint.hidden = true;
    hint.textContent = "";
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

    const clearHover = () => {
      this.onHoverPart?.(null);
      this.highlightPart(null);
      $("coordHud").hidden = true;
    };
    dom.addEventListener("pointerleave", clearHover);
    dom.addEventListener("pointermove", (e) => {
      if (e.buttons) return clearHover();
      // Live hover coordinate preview on fine pointers (mouse / trackpad / Apple Pencil hover)
      if ((e.pointerType === "mouse" || e.pointerType === "pen") && this.pickableMeshes.length) {
        const hit = this._raycastClient(e.clientX, e.clientY);
        const hud = $("coordHud");
        if (hit) {
          const partId = hit.object.userData.partId;
          this.onHoverPart?.(partId);
          this.highlightPart($("inspPanel-parts").hidden ? null : partId);
          const cad = threeToCad(hit.point);
          hud.hidden = false;
          $("coordHudXYZ").textContent = `X ${fmtNum(cad[0], 1)} · Y ${fmtNum(cad[1], 1)} · Z ${fmtNum(cad[2], 1)} mm`;
          $("coordHudPart").textContent = this._resolveHitPartName(hit);
        } else {
          clearHover();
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
      if (this.mode === "orbit" || this.mode === "sketch") return;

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
    if (this.isSliceMode) {
      this._raycaster.params.Line.threshold = Math.max(1.4, this.modelRadius * 0.012);
    }
    const visibleTargets = this.pickableMeshes.filter((m) => m.visible);
    const hits = this._raycaster.intersectObjects(visibleTargets, false);
    if (!this.isSliceMode) {
      return hits.find((hit) => this._retained(hit.point)) || null;
    }
    // Respect current layer drawRange when picking sliced G-code lines
    for (const h of hits) {
      const dr = h.object.geometry?.drawRange;
      if (dr && typeof h.index === "number" && h.index >= dr.count) continue;
      if (h.object.material && h.object.material.opacity < 0.25) continue;
      return h;
    }
    return null;
  }

  _resolveHitPartName(hit) {
    if (!hit || !hit.object) return "";
    const ud = hit.object.userData;
    if (ud && ud.isSliceFeature) {
      const segIdx = typeof hit.index === "number" ? Math.floor(hit.index / 2) : 0;
      const layerNum = (ud.segLayer && segIdx < ud.segLayer.length ? ud.segLayer[segIdx] : 0) + 1;
      return `第 ${ud.plateIndex} 盘 · 第 ${layerNum} 层 · ${ud.featLabel}`;
    }
    return this._resolvePartName(hit.object);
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
    const part = this._resolveHitPartName(hit);
    const cam = this.getCameraPose();
    const hud = $("coordHud");
    hud.hidden = false;
    $("coordHudXYZ").textContent = `X ${fmtNum(pos[0], 2)} · Y ${fmtNum(pos[1], 2)} · Z ${fmtNum(pos[2], 2)} mm`;
    $("coordHudPart").textContent = part;
    return { pos, normal, part, camera: cam };
  }

  getCameraPose() {
    return {
      ...(this.camera.isOrthographicCamera ? { projection: "orthographic", height: this._viewHeight() } : {}),
      sections: structuredClone(this.sections),
      pos: [round2(this.camera.position.x), round2(this.camera.position.y), round2(this.camera.position.z)],
      target: [round2(this.controls.target.x), round2(this.controls.target.y), round2(this.controls.target.z)],
    };
  }

  _raycastNormalized(nx, ny) {
    if (!this.pickableMeshes.length) return null;
    const rect = this.renderer.domElement.getBoundingClientRect();
    return this._raycastClient(rect.left + nx * rect.width, rect.top + ny * rect.height);
  }

  _projectNormOntoViewPlane(nx, ny, planePoint3) {
    const ndc = new THREE.Vector2(nx * 2 - 1, -ny * 2 + 1);
    this._raycaster.setFromCamera(ndc, this.camera);
    const camDir = new THREE.Vector3();
    this.camera.getWorldDirection(camDir);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, planePoint3);
    const out = new THREE.Vector3();
    return this._raycaster.ray.intersectPlane(plane, out) ? out : null;
  }

  /** Extract compact 3D geometric metadata (parts, CAD mm bbox, dominant normal, 3D arrows & anchor pin) from 2D strokes. */
  analyzeSketchStrokes(strokes) {
    const list = Array.isArray(strokes) ? strokes : [];
    const cam = this.getCameraPose();
    const hits = [];
    const partCounts = new Map();
    const toolsSet = new Set();
    const arrows = [];

    const recordHit = (hit) => {
      if (!hit || !hit.point) return;
      const cadPos = threeToCad(hit.point);
      let cadNorm = null;
      if (hit.face && hit.face.normal) {
        const nWorld = hit.face.normal.clone().transformDirection(hit.object.matrixWorld).normalize();
        cadNorm = [round3(nWorld.x), round3(-nWorld.z), round3(nWorld.y)];
      }
      const part = this._resolveHitPartName(hit);
      if (part) partCounts.set(part, (partCounts.get(part) || 0) + 1);
      hits.push({ cadPos, cadNorm, part, point3: hit.point.clone() });
    };

    const samplePoint = (nx, ny) => {
      const hit = this._raycastNormalized(nx, ny);
      if (hit) recordHit(hit);
      return hit;
    };

    for (const st of list) {
      if (!st || !st.tool) continue;
      toolsSet.add(st.tool);

      if (st.tool === "pen" && Array.isArray(st.points) && st.points.length) {
        const pts = st.points;
        const maxSamples = 24;
        const step = Math.max(1, Math.floor(pts.length / maxSamples));
        let minNx = 1, maxNx = 0, minNy = 1, maxNy = 0;
        for (let i = 0; i < pts.length; i += step) {
          const p = pts[i];
          if (p.nx < minNx) minNx = p.nx;
          if (p.nx > maxNx) maxNx = p.nx;
          if (p.ny < minNy) minNy = p.ny;
          if (p.ny > maxNy) maxNy = p.ny;
          samplePoint(p.nx, p.ny);
        }
        const last = pts[pts.length - 1];
        samplePoint(last.nx, last.ny);
        // Also probe a 3x3 interior grid when stroke spans a loop/region so circled holes/faces always hit
        if (pts.length >= 6 && (maxNx - minNx > 0.02 || maxNy - minNy > 0.02)) {
          for (const fx of [0.25, 0.5, 0.75]) {
            for (const fy of [0.25, 0.5, 0.75]) {
              samplePoint(minNx + (maxNx - minNx) * fx, minNy + (maxNy - minNy) * fy);
            }
          }
        }
      } else if (st.tool === "circle" && st.start && st.end) {
        const cx = (st.start.nx + st.end.nx) * 0.5;
        const cy = (st.start.ny + st.end.ny) * 0.5;
        const rx = Math.abs(st.end.nx - st.start.nx) * 0.5;
        const ry = Math.abs(st.end.ny - st.start.ny) * 0.5;
        samplePoint(cx, cy);
        for (let k = 0; k < 12; k++) {
          const a = (k / 12) * Math.PI * 2;
          samplePoint(cx + Math.cos(a) * rx, cy + Math.sin(a) * ry);
        }
        for (const f of [-0.45, 0.45]) {
          samplePoint(cx + rx * f, cy);
          samplePoint(cx, cy + ry * f);
        }
      } else if (st.tool === "rect" && st.start && st.end) {
        const x0 = Math.min(st.start.nx, st.end.nx);
        const x1 = Math.max(st.start.nx, st.end.nx);
        const y0 = Math.min(st.start.ny, st.end.ny);
        const y1 = Math.max(st.start.ny, st.end.ny);
        for (const fx of [0, 0.25, 0.5, 0.75, 1]) {
          for (const fy of [0, 0.25, 0.5, 0.75, 1]) {
            samplePoint(x0 + (x1 - x0) * fx, y0 + (y1 - y0) * fy);
          }
        }
      } else if (st.tool === "arrow" && st.start && st.end) {
        const hStart = samplePoint(st.start.nx, st.start.ny);
        const hEnd = samplePoint(st.end.nx, st.end.ny);
        samplePoint((st.start.nx + st.end.nx) * 0.5, (st.start.ny + st.end.ny) * 0.5);

        let pFrom3 = hStart?.point?.clone() || null;
        let pTo3 = hEnd?.point?.clone() || null;
        let toOnSurface = Boolean(hEnd);

        if (pFrom3 && !pTo3) {
          pTo3 = this._projectNormOntoViewPlane(st.end.nx, st.end.ny, pFrom3);
          toOnSurface = false;
        } else if (!pFrom3 && pTo3) {
          pFrom3 = this._projectNormOntoViewPlane(st.start.nx, st.start.ny, pTo3);
          toOnSurface = true;
        } else if (!pFrom3 && !pTo3) {
          // Even if drawn in open space beside the model, project onto the camera view plane to capture exact 3D direction
          const refPt = hits.length ? hits[hits.length - 1].point3 : this.modelCenter;
          pFrom3 = this._projectNormOntoViewPlane(st.start.nx, st.start.ny, refPt);
          pTo3 = this._projectNormOntoViewPlane(st.end.nx, st.end.ny, refPt);
          toOnSurface = false;
        }

        if (pFrom3 && pTo3) {
          const fromCad = threeToCad(pFrom3);
          const toCad = threeToCad(pTo3);
          const dx = toCad[0] - fromCad[0];
          const dy = toCad[1] - fromCad[1];
          const dz = toCad[2] - fromCad[2];
          const dist = Math.hypot(dx, dy, dz);
          arrows.push({
            from: fromCad,
            to: toCad,
            dir: dist > 1e-6 ? [round3(dx / dist), round3(dy / dist), round3(dz / dist)] : [0, 0, 0],
            dist_mm: round2(dist),
            to_on_surface: toOnSurface,
          });
        }
      }
    }

    const parts = [...partCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([name]) => name);

    let bbox_mm = null;
    let dominant_normal = null;
    let anchorPin = { camera: cam };

    if (hits.length) {
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      let nxSum = 0, nySum = 0, nzSum = 0, nCount = 0;

      for (const h of hits) {
        const [x, y, z] = h.cadPos;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
        if (h.cadNorm) {
          nxSum += h.cadNorm[0];
          nySum += h.cadNorm[1];
          nzSum += h.cadNorm[2];
          nCount++;
        }
      }

      const cx = round2((minX + maxX) * 0.5);
      const cy = round2((minY + maxY) * 0.5);
      const cz = round2((minZ + maxZ) * 0.5);
      bbox_mm = {
        min: [round2(minX), round2(minY), round2(minZ)],
        max: [round2(maxX), round2(maxY), round2(maxZ)],
        size: [round2(maxX - minX), round2(maxY - minY), round2(maxZ - minZ)],
        center: [cx, cy, cz],
      };

      if (nCount > 0) {
        const nLen = Math.hypot(nxSum, nySum, nzSum);
        if (nLen > 1e-5) {
          dominant_normal = [round3(nxSum / nLen), round3(nySum / nLen), round3(nzSum / nLen)];
        }
      }

      // Anchor 3D badge on the surface hit closest to the drawn bbox center
      let bestHit = hits[0];
      let bestDist2 = Infinity;
      for (const h of hits) {
        const d2 = (h.cadPos[0] - cx) ** 2 + (h.cadPos[1] - cy) ** 2 + (h.cadPos[2] - cz) ** 2;
        if (d2 < bestDist2) {
          bestDist2 = d2;
          bestHit = h;
        }
      }

      anchorPin = {
        pos: bestHit.cadPos,
        normal: dominant_normal || bestHit.cadNorm || undefined,
        part: parts[0] || bestHit.part || "",
        camera: cam,
      };
    }

    const sketchMeta = {
      stroke_count: list.length,
      hit_count: hits.length,
      tools: [...toolsSet],
      parts,
      ...(bbox_mm ? { bbox_mm } : {}),
      ...(dominant_normal ? { dominant_normal } : {}),
      ...(arrows.length ? { arrows } : {}),
    };

    return { sketchMeta, anchorPin };
  }

  /** Synchronously render the 3D scene and composite vector Pencil strokes into a crisp PNG data URL. */
  captureCompositedSketchPng(drawStrokesFn) {
    // Force a fresh WebGL render right before readback so drawing buffer is never blank
    this.renderer.render(this.scene, this.camera);

    const src = this.renderer.domElement;
    const srcW = Math.max(1, src.width || this.hostEl.clientWidth);
    const srcH = Math.max(1, src.height || this.hostEl.clientHeight);
    const maxDim = 1440;
    const scale = Math.min(1, maxDim / Math.max(srcW, srcH));
    const outW = Math.max(1, Math.round(srcW * scale));
    const outH = Math.max(1, Math.round(srcH * scale));

    const off = document.createElement("canvas");
    off.width = outW;
    off.height = outH;
    const ctx = off.getContext("2d");

    // Paint theme-matched studio backdrop (WebGL canvas uses alpha: true)
    const isDark = this.themeScheme === "dark";
    ctx.fillStyle = isDark ? "#0b0e14" : "#f3f5f8";
    ctx.fillRect(0, 0, outW, outH);
    const grad = ctx.createRadialGradient(outW * 0.5, outH * 0.38, 0, outW * 0.5, outH * 0.38, Math.max(outW, outH) * 0.62);
    grad.addColorStop(0, isDark ? "#202937" : "#ffffff");
    grad.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, outW, outH);

    // Draw live 3D model viewport + crisp vector Pencil strokes
    ctx.drawImage(src, 0, 0, outW, outH);
    if (typeof drawStrokesFn === "function") {
      drawStrokesFn(ctx, outW, outH);
    }

    return {
      dataUrl: off.toDataURL("image/png"),
      width: outW,
      height: outH,
    };
  }

  _handleMeasureHit(hit) {
    if (this.measurePts.length >= 2) {
      this.clearMeasure();
    }
    const cadPt = threeToCad(hit.point);
    this.measurePts.push({ three: hit.point.clone(), cad: cadPt, part: this._resolveHitPartName(hit) });
    this._rebuildMeasureVisuals();

    $("stageModeHint").textContent = this.measurePts.length === 1 ? "已选 P1 · 轻点第二个位置" : "轻点可开始下一次测距";
    if (this.measurePts.length === 1) this.onMeasureUpdate?.(null);
    if (this.measurePts.length === 2) {
      const p1 = this.measurePts[0].cad;
      const p2 = this.measurePts[1].cad;
      const dx = round2(p2[0] - p1[0]);
      const dy = round2(p2[1] - p1[1]);
      const dz = round2(p2[2] - p1[2]);
      const dist = round2(Math.hypot(dx, dy, dz));
      const midCad = [round2((p1[0] + p2[0]) / 2), round2((p1[1] + p2[1]) / 2), round2((p1[2] + p2[2]) / 2)];
      const cam = this.getCameraPose();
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

    const dotR = Math.max(0.1, this.modelRadius * 0.009);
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
      pill.textContent = `${dist.toFixed(2)} mm`;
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

  async loadModel(url, expectedFormat, signal) {
    const res = await fetch(url, { signal });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `加载失败 (HTTP ${res.status})`);
    }
    const fmt = (res.headers.get("X-Model-Format") || expectedFormat || "glb").toLowerCase();
    $("stageLoadingText").textContent = "正在读取 " + fmt.toUpperCase() + " 几何数据…";
    const buf = await res.arrayBuffer();
    $("stageLoadingText").textContent = "正在构建零件树与轮廓线…";
    await new Promise((resolve) => requestAnimationFrame(resolve));
    signal.throwIfAborted();

    const container = new THREE.Group();
    container.name = "cad_model_root";

    let gltfParser = null;
    if (fmt === "stl") {
      const loader = new STLLoader();
      const geo = loader.parse(buf);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0x8196ae,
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
      signal.throwIfAborted();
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
      const path = [cleanName];
      for (let parent = obj.parent; parent && parent !== container; parent = parent.parent) {
        const index = gltfParser?.associations?.get(parent)?.nodes;
        const name = gltfParser?.json?.nodes?.[index]?.name?.replace(/^\//, "");
        if (name && path[0] !== name && !path[0].startsWith(name + "/")) path.unshift(name);
      }
      obj.userData.cadPartName = path.join("/");
      obj.userData.partId = "p" + idx;

      // Clone material so per-part shading/X-Ray toggles never conflict
      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map((m) => m.clone());
      } else if (obj.material) {
        obj.material = obj.material.clone();
      }
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      mats.forEach((m) => {
        if (!m) return;
        m.userData.origSide = m.side;
        m.userData.origOpacity = m.opacity;
        m.userData.origTransparent = m.transparent;
        m.userData.origDepthWrite = m.depthWrite;
      });

      this.pickableMeshes.push(obj);
      this.partEntries.push({ id: `p${idx}`, name: obj.userData.cadPartName, mesh: obj, visible: true });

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

    if (!this.pickableMeshes.length || this.modelBox.isEmpty() || !Number.isFinite(size.length())) {
      throw new Error("文件中没有可显示的几何数据");
    }
    this._buildGrid(size);
    this.setSections();
    $("sectionTools").hidden = false;
    this.applyShadingState();
    this.setCameraPreset("iso", false);

    // CAD bounds: [size_X_cad, size_Y_cad, size_Z_cad] = [size.x, size.z, size.y]
    const cadBounds = [round2(size.x), round2(size.z), round2(size.y)];
    this.onBoundsReady?.(cadBounds);
    this.onPartsReady?.(this.partEntries);
    return { cadBounds, partCount: this.partEntries.length, format: fmt };
  }

  async loadSliceToolpath(toolpathUrl, plateMeta, palette, signal) {
    this.clearModel();
    this.isSliceMode = true;
    const res = await fetch(toolpathUrl, { signal });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `切片刀路加载失败 (HTTP ${res.status})`);
    }
    const buf = await res.arrayBuffer();
    signal.throwIfAborted();
    const dv = new DataView(buf);
    if (buf.byteLength < 32) throw new Error("切片二进制流损坏");

    const magic =
      String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== "CRG1") throw new Error(`未知刀路格式: ${magic}`);

    const numLayers = dv.getUint32(8, true);
    const numSegs = dv.getUint32(12, true);
    const bedX = dv.getFloat32(16, true) || 256.0;
    const bedY = dv.getFloat32(20, true) || 256.0;
    const maxZ = dv.getFloat32(24, true) || 0.0;

    const layersZ = new Float32Array(numLayers);
    let ptr = 32;
    for (let i = 0; i < numLayers; i += 1) {
      layersZ[i] = dv.getFloat32(ptr, true);
      ptr += 12; // z_mm(4) + seg_offset(4) + seg_count(4)
    }

    const segBase = ptr;
    const nFeats = 9;
    const featCounts = new Uint32Array(nFeats);
    for (let i = 0; i < numSegs; i += 1) {
      const fId = dv.getUint8(segBase + i * 24 + 20);
      if (fId < nFeats) featCounts[fId] += 1;
    }

    const featPositions = Array.from({ length: nFeats }, (_, f) =>
      featCounts[f] > 0 ? new Float32Array(featCounts[f] * 6) : null
    );
    const featSegLayers = Array.from({ length: nFeats }, (_, f) =>
      featCounts[f] > 0 ? new Uint16Array(featCounts[f]) : null
    );
    const featLayerEnds = Array.from({ length: nFeats }, (_, f) =>
      featCounts[f] > 0 ? new Uint32Array(Math.max(1, numLayers)) : null
    );
    const featCursors = new Uint32Array(nFeats);

    let minX = Infinity, maxX = -Infinity, minY3 = Infinity, maxY3 = -Infinity, minZ3 = Infinity, maxZ3 = -Infinity;

    for (let i = 0; i < numSegs; i += 1) {
      const off = segBase + i * 24;
      const x1 = dv.getFloat32(off, true);
      const y1 = dv.getFloat32(off + 4, true);
      const x2 = dv.getFloat32(off + 8, true);
      const y2 = dv.getFloat32(off + 12, true);
      const zc = dv.getFloat32(off + 16, true);
      const fId = dv.getUint8(off + 20);
      const lIdx = dv.getUint16(off + 22, true);
      if (fId >= nFeats || !featPositions[fId]) continue;

      const cur = featCursors[fId];
      const pArr = featPositions[fId];
      const pOff = cur * 6;
      // CAD -> Three.js: (x, y, z)_cad -> (x, z, -y)_three
      pArr[pOff] = x1;
      pArr[pOff + 1] = zc;
      pArr[pOff + 2] = -y1;
      pArr[pOff + 3] = x2;
      pArr[pOff + 4] = zc;
      pArr[pOff + 5] = -y2;

      featSegLayers[fId][cur] = lIdx;
      featCursors[fId] = cur + 1;
      if (lIdx < numLayers) {
        featLayerEnds[fId][lIdx] = (cur + 1) * 2;
      }

      if (x1 < minX) minX = x1;
      if (x2 < minX) minX = x2;
      if (x1 > maxX) maxX = x1;
      if (x2 > maxX) maxX = x2;
      if (zc < minY3) minY3 = zc;
      if (zc > maxY3) maxY3 = zc;
      const nz1 = -y1;
      const nz2 = -y2;
      if (nz1 < minZ3) minZ3 = nz1;
      if (nz2 < minZ3) minZ3 = nz2;
      if (nz1 > maxZ3) maxZ3 = nz1;
      if (nz2 > maxZ3) maxZ3 = nz2;
    }

    // Prefix-fill layerEndVerts for layers where a feature had 0 segments
    for (let f = 0; f < nFeats; f += 1) {
      const ends = featLayerEnds[f];
      if (!ends) continue;
      let running = 0;
      for (let l = 0; l < numLayers; l += 1) {
        if (ends[l] > running) running = ends[l];
        else ends[l] = running;
      }
    }

    const container = new THREE.Group();
    container.name = "slice_toolpath_root";

    // Build virtual PEI build plate (X in [0..bedX], Y_cad in [0..bedY] -> Z_three in [-bedY..0])
    const bedGroup = new THREE.Group();
    bedGroup.name = "virtual_build_plate";
    const plateGeo = new THREE.PlaneGeometry(bedX, bedY);
    plateGeo.rotateX(-Math.PI / 2);
    plateGeo.translate(bedX / 2, -0.06, -bedY / 2);
    const plateMat = new THREE.MeshBasicMaterial({
      color: 0x1e293b,
      transparent: true,
      opacity: 0.34,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const plateMesh = new THREE.Mesh(plateGeo, plateMat);
    plateMesh.raycast = () => {};
    bedGroup.add(plateMesh);

    const borderPts = [
      new THREE.Vector3(0, 0.02, 0),
      new THREE.Vector3(bedX, 0.02, 0),
      new THREE.Vector3(bedX, 0.02, -bedY),
      new THREE.Vector3(0, 0.02, -bedY),
      new THREE.Vector3(0, 0.02, 0),
    ];
    const borderLine = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(borderPts),
      new THREE.LineBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.78 })
    );
    borderLine.raycast = () => {};
    bedGroup.add(borderLine);

    const bedGrid = new THREE.GridHelper(Math.max(bedX, bedY), Math.round(Math.max(bedX, bedY) / 16), 0x475569, 0x334155);
    bedGrid.position.set(bedX / 2, -0.02, -bedY / 2);
    bedGrid.material.transparent = true;
    bedGrid.material.opacity = 0.28;
    bedGrid.raycast = () => {};
    bedGrid.visible = this.showGrid;
    bedGroup.add(bedGrid);
    $("gridStep").textContent = fmtNum(Math.max(bedX, bedY) / Math.round(Math.max(bedX, bedY) / 16), 1) + " mm";
    container.add(bedGroup);

    const palMap = new Map((palette || []).map((p) => [p.id, p]));
    const featureMeshes = new Map();
    const plateIndex = plateMeta?.index || 1;

    for (let f = 0; f < nFeats; f += 1) {
      if (!featPositions[f]) continue;
      const fdef = palMap.get(f) || { id: f, label: `特征 ${f}`, color: "#94a3b8" };
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(featPositions[f], 3));
      geo.setDrawRange(0, featCounts[f] * 2);
      const isAlert = f === 5 || f === 6;
      const mat = new THREE.LineBasicMaterial({
        color: new THREE.Color(fdef.color),
        transparent: true,
        opacity: isAlert ? 1.0 : 0.92,
      });
      const lines = new THREE.LineSegments(geo, mat);
      lines.name = `slice_feat_${f}`;
      lines.renderOrder = isAlert ? 6 : 2;
      lines.userData = {
        isSliceFeature: true,
        featId: f,
        featLabel: fdef.label,
        plateIndex,
        segLayer: featSegLayers[f],
        layerEndVerts: featLayerEnds[f],
        baseOpacity: isAlert ? 1.0 : 0.92,
      };
      container.add(lines);
      featureMeshes.set(f, lines);
      this.pickableMeshes.push(lines);
    }

    // Render glowing red warning rings at any detected floating/cantilever risk locations!
    const floatIssues = plateMeta?.audit?.floating_issues || [];
    if (floatIssues.length) {
      const warnGroup = new THREE.Group();
      warnGroup.name = "floating_warning_markers";
      floatIssues.slice(0, 6).forEach((iss) => {
        if (!Array.isArray(iss.pos_mm) || iss.pos_mm.length !== 3) return;
        const p3 = cadToThree(iss.pos_mm);
        const r = iss.area_mm2 > 0 ? Math.max(4, Math.min(18, Math.sqrt(iss.area_mm2 / Math.PI))) : 8;
        const ringGeo = new THREE.RingGeometry(Math.max(2, r - 1.2), r + 0.8, 28);
        ringGeo.rotateX(-Math.PI / 2);
        const ringMat = new THREE.MeshBasicMaterial({
          color: 0xff2e4c,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.88,
          depthTest: false,
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.copy(p3);
        ring.renderOrder = 18;
        ring.raycast = () => {};
        warnGroup.add(ring);
      });
      container.add(warnGroup);
    }

    this.modelRoot = container;
    this.scene.add(container);
    this.gridGroup.visible = false; // Replace default grid with accurate printer build plate

    const hasSegs = Number.isFinite(minX);
    if (hasSegs) {
      this.modelBox.set(
        new THREE.Vector3(minX, Math.min(0, minY3), minZ3),
        new THREE.Vector3(maxX, Math.max(maxZ, maxY3), maxZ3)
      );
    } else {
      this.modelBox.set(new THREE.Vector3(0, 0, -bedY), new THREE.Vector3(bedX, 20, 0));
    }
    this.modelBox.getCenter(this.modelCenter);
    const size = this.modelBox.getSize(new THREE.Vector3());
    // Frame nicely over the printed objects + bed context
    this.modelRadius = Math.max(40, Math.min(Math.max(bedX, bedY) * 0.72, size.length() * 0.68));

    this.sliceState = {
      plateIndex,
      bedGrid,
      plateMat,
      numLayers,
      layersZ,
      maxLayer: numLayers,
      bedX,
      bedY,
      featureMeshes,
      visibleFeatures: new Set([...featureMeshes.keys()]),
      focusMode: "all",
    };

    this.setTheme(this.themeScheme);
    // Populate "零件树" tab with printed objects on this plate (read-only info entries)
    this.partEntries = (plateMeta?.objects || []).map((name, i) => ({
      id: `obj_${i + 1}`,
      name,
      mesh: null,
      visible: true,
      readOnly: true,
    }));

    this.setCameraPreset("iso", false);

    const cadBounds = hasSegs
      ? [round2(maxX - minX), round2(maxZ3 - minZ3), round2(Math.max(maxZ, maxY3))]
      : [bedX, bedY, 0];
    this.onBoundsReady?.(cadBounds);
    this.onPartsReady?.(this.partEntries);
    return { cadBounds, numLayers, layersZ, numSegs, bedSize: [bedX, bedY] };
  }

  setSliceMaxLayer(layerOneBased) {
    const st = this.sliceState;
    if (!st) return 0;
    const clamped = Math.max(1, Math.min(st.numLayers, Math.round(layerOneBased)));
    st.maxLayer = clamped;
    const idx = clamped - 1;
    st.featureMeshes.forEach((lines) => {
      const ends = lines.userData.layerEndVerts;
      const count = ends && idx < ends.length ? ends[idx] : 0;
      lines.geometry.setDrawRange(0, count);
    });
    return st.layersZ[idx] || 0;
  }

  setSliceFeatureVisible(featId, visible) {
    const st = this.sliceState;
    if (!st) return;
    st.focusMode = "custom";
    if (visible) st.visibleFeatures.add(featId);
    else st.visibleFeatures.delete(featId);
    this._applySliceFeatureStyles();
  }

  setSliceFocusMode(focusMode) {
    const st = this.sliceState;
    if (!st) return;
    st.focusMode = focusMode;
    if (focusMode === "all") {
      st.visibleFeatures = new Set([...st.featureMeshes.keys()]);
    }
    this._applySliceFeatureStyles();
  }

  _applySliceFeatureStyles() {
    const st = this.sliceState;
    if (!st) return;
    const focusMap = { support: 5, brim: 6, overhang: 2 };
    const focusId = focusMap[st.focusMode];

    st.featureMeshes.forEach((lines, fId) => {
      if (focusId !== undefined) {
        if (fId === focusId) {
          lines.visible = true;
          lines.material.opacity = 1.0;
          lines.renderOrder = 10;
        } else if (fId === 0) {
          // Keep outer walls ghosted at 16% opacity so support/brim location on the model is unmistakable!
          lines.visible = true;
          lines.material.opacity = 0.16;
          lines.renderOrder = 1;
        } else {
          lines.visible = false;
        }
      } else {
        lines.visible = st.visibleFeatures.has(fId);
        lines.material.opacity = lines.userData.baseOpacity ?? 0.92;
        lines.renderOrder = fId === 5 || fId === 6 ? 6 : 2;
      }
      lines.material.needsUpdate = true;
    });
  }

  clearModel() {
    this._flyAnim = null;
    this.isolatedId = null;
    this.highlightOverlay?.removeFromParent();
    this.highlightOverlay?.material.dispose();
    this.highlightOverlay = null;
    this.highlightedId = null;
    this.previousVisibility = null;
    this.activeNoteId = null;
    this.sections = {};
    this.clipPlanes = [];
    $("sectionTools").hidden = true;
    $("sectionSliders").replaceChildren();
    if (this.modelRoot) {
      this.scene.remove(this.modelRoot);
      this.modelRoot.traverse((obj) => {
        obj.geometry?.dispose?.();
        if (Array.isArray(obj.material)) obj.material.forEach((m) => m.dispose?.());
        else obj.material?.dispose?.();
      });
      this.modelRoot = null;
    }
    this.isSliceMode = false;
    this.sliceState = null;
    this.gridGroup.visible = this.showGrid;
    this.pickableMeshes = [];
    this.partEntries = [];
    this.edgeLines = [];
    this.setDraftPin(null);
    this.setSavedNotes([]);
    this.clearMeasure();
    $("coordHud").hidden = true;
  }

  _sectionRanges() {
    const { min, max } = this.modelBox;
    return { X: [min.x, max.x], Y: [-max.z, -min.z], Z: [min.y, max.y] };
  }

  setSections(sections = {}) {
    this.sections = {};
    const ranges = this._sectionRanges();
    const sliders = $("sectionSliders");
    sliders.replaceChildren();
    for (const button of document.querySelectorAll("[data-axis]")) {
      const axis = button.dataset.axis;
      const [min, max] = ranges[axis].map(round2);
      button.disabled = max <= min;
      const section = sections[axis];
      const active = !button.disabled && Boolean(section);
      button.setAttribute("aria-pressed", String(active));
      if (!active) continue;
      const position = Math.max(min, Math.min(max, round2(section.position)));
      const state = { position, flip: Boolean(section.flip) };
      this.sections[axis] = state;
      const row = element("div", "section-row");
      const label = element("label", "", axis);
      const input = document.createElement("input");
      input.type = "range";
      label.htmlFor = input.id = "clip-" + axis;
      input.min = min;
      input.max = max;
      input.step = "0.01";
      input.value = position;
      const output = element("output", "", position.toFixed(2) + " mm");
      input.addEventListener("input", () => {
        state.position = input.valueAsNumber;
        output.value = state.position.toFixed(2) + " mm";
        this._applySections();
      });
      const flip = action("flip", "反转 " + axis + " 轴剖切方向", () => {
        state.flip = !state.flip;
        flip.setAttribute("aria-pressed", String(state.flip));
        this._applySections();
      });
      flip.setAttribute("aria-pressed", String(state.flip));
      row.append(label, input, output, flip);
      sliders.append(row);
    }
    $("sectionReset").hidden = !sliders.childElementCount;
    sliders.hidden = false;
    $("sectionToggle").setAttribute("aria-expanded", "true");
    this._applySections();
  }

  toggleSection(axis) {
    const next = { ...this.sections };
    if (next[axis]) delete next[axis];
    else {
      const [min, max] = this._sectionRanges()[axis];
      next[axis] = { position: (min + max) / 2, flip: false };
    }
    this.setSections(next);
  }

  _applySections() {
    const axes = { X: [1, 0, 0], Y: [0, 1, 0], Z: [0, 0, 1] };
    this.clipPlanes = Object.entries(this.sections).map(([axis, { position, flip }]) => {
      const direction = flip ? 1 : -1;
      return new THREE.Plane(cadToThree(axes[axis]).multiplyScalar(direction), -position * direction);
    });
    // Local planes keep the millimetre reference grid intact.
    this.modelRoot?.traverse((obj) => {
      if (!obj.material || this.isSliceMode) return;
      for (const mat of [obj.material].flat()) {
        if ((mat.clippingPlanes?.length || 0) !== this.clipPlanes.length) mat.needsUpdate = true;
        mat.clippingPlanes = this.clipPlanes;
        if (obj.isMesh && obj !== this.highlightOverlay) mat.side = this.clipPlanes.length ? THREE.DoubleSide : mat.userData.origSide;
      }
    });
    this.pin3DGroup.children.forEach((obj) => {
      obj.visible = this._retained(obj.userData.anchor);
    });
    $("coordHud").hidden = true;
  }

  _retained(point) {
    return this.clipPlanes.every((plane) => plane.distanceToPoint(point) >= -1e-5);
  }

  highlightPart(id) {
    if (this.highlightedId === id) return;
    this.highlightedId = id;
    this.highlightOverlay?.removeFromParent();
    if (!id) return;
    const part = this.partEntries.find((entry) => entry.id === id);
    if (!part?.mesh || !part.visible) return;
    // Draw a translucent silhouette through the housing without changing the part's PBR material.
    if (!this.highlightOverlay) {
      const material = new THREE.MeshBasicMaterial({
        color: 0x4e9dff, transparent: true, opacity: .36,
        depthTest: false, depthWrite: false, toneMapped: false,
      });
      this.highlightOverlay = new THREE.Mesh(part.mesh.geometry, material);
      this.highlightOverlay.renderOrder = 11;
    }
    this.highlightOverlay.geometry = part.mesh.geometry;
    this.highlightOverlay.material.clippingPlanes = this.clipPlanes;
    part.mesh.add(this.highlightOverlay);
  }

  setPartVisible(partId, visible) {
    const entry = this.partEntries.find((p) => p.id === partId);
    if (!entry?.mesh) return;
    this.isolatedId = null;
    this.previousVisibility = null;
    entry.mesh.visible = entry.visible = visible;
  }

  isolatePart(partId) {
    if (this.isSliceMode) return;
    if (!this.isolatedId) this.previousVisibility = this.partEntries.map((p) => p.visible);
    const restore = this.isolatedId === partId;
    this.partEntries.forEach((part, index) => {
      part.mesh.visible = part.visible = restore ? this.previousVisibility[index] : part.id === partId;
    });
    this.isolatedId = restore ? null : partId;
    if (restore) this.previousVisibility = null;
  }

  showAllParts() {
    this.isolatedId = null;
    this.previousVisibility = null;
    this.partEntries.forEach((part) => {
      if (part.mesh) part.mesh.visible = part.visible = true;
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
    this.gridGroup.visible = on && !this.isSliceMode;
    if (this.sliceState) this.sliceState.bedGrid.visible = on;
    $("axisHud").hidden = !on;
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

  _updateProjection(width, height) {
    const aspect = width / height;
    if (this.camera.isOrthographicCamera) {
      const half = this.orthoHeight / 2;
      Object.assign(this.camera, { left: -half * aspect, right: half * aspect, top: half, bottom: -half });
    } else {
      this.camera.aspect = aspect;
    }
    this.camera.updateProjectionMatrix();
    this.camera.updateMatrixWorld();
  }

  _viewHeight() {
    if (this.camera.isOrthographicCamera) return this.orthoHeight / this.camera.zoom;
    return 2 * this.camera.position.distanceTo(this.controls.target) * this.tanHalfFov;
  }

  setProjection(orthographic, height = this._viewHeight()) {
    this._flyAnim = null;
    const old = this.camera;
    const camera = orthographic ? this.orthographic : this.perspective;
    const target = this.controls.target;
    const direction = old.position.clone().sub(target).normalize();
    // Match the scale at the orbit target even after an orthographic dolly.
    const distance = orthographic ? Math.max(this.modelRadius * 3, old.position.distanceTo(target))
      : height / (2 * this.tanHalfFov);
    if (orthographic) this.orthoHeight = height;
    camera.zoom = 1;
    camera.position.copy(target).addScaledVector(direction, distance);
    camera.quaternion.copy(old.quaternion);
    this.controls.object = this.camera = camera;
    this.controls.update();
    this._updateProjection(Math.max(1, this.hostEl.clientWidth), Math.max(1, this.hostEl.clientHeight));
    const button = $("projectionBtn");
    button.replaceChildren(icon(orthographic ? "edges" : "perspective"), orthographic ? "正交" : "透视");
    button.setAttribute("aria-pressed", String(orthographic));
    button.title = orthographic ? "切换透视投影" : "切换正交投影";
  }

  setCameraPreset(preset, animate = true) {
    if (!this.modelRoot) return;
    const directions = {
      iso: [1, .82, -1], front: [0, 0, -1], back: [0, 0, 1],
      right: [1, 0, 0], left: [-1, 0, 0], top: [0, 1, .000001], bottom: [0, -1, .000001],
    };
    const dir = preset === "fit" ? this.camera.position.clone().sub(this.controls.target).normalize()
      : new THREE.Vector3(...directions[preset]).normalize();
    const center = this.modelCenter;
    const right = new THREE.Vector3().crossVectors(this.camera.up, dir).normalize();
    const up = new THREE.Vector3().crossVectors(dir, right);
    const aspect = this.hostEl.clientWidth / Math.max(1, this.hostEl.clientHeight);
    const limitX = aspect * (this.hostEl.clientWidth < 600 ? .69 : .78);
    const limitY = this.hostEl.clientHeight < 460 ? .62 : .73;
    let distance = 0;
    let height = 0;
    // Fit all eight CAD box corners including depth, with clearance for the tool islands.
    const half = this.modelBox.getSize(new THREE.Vector3()).multiplyScalar(.5);
    for (const x of [-half.x, half.x]) {
      for (const y of [-half.y, half.y]) {
        for (const z of [-half.z, half.z]) {
          const corner = new THREE.Vector3(x, y, z);
          const extent = Math.max(Math.abs(corner.dot(right)) / limitX, Math.abs(corner.dot(up)) / limitY);
          height = Math.max(height, extent * 2);
          distance = Math.max(distance, extent / this.tanHalfFov + corner.dot(dir));
        }
      }
    }
    if (this.camera.isOrthographicCamera) {
      this.orthoHeight = Math.max(.1, height);
      this.camera.zoom = 1;
      this._updateProjection(this.hostEl.clientWidth, this.hostEl.clientHeight);
      distance = this.modelRadius * 3;
    }
    const target = center.clone().addScaledVector(dir, Math.max(distance, 2));
    this.flyTo(target, center, animate ? 380 : 0);
    this.markPreset(preset);
  }

  markPreset(preset) {
    $("viewSelect").value = preset && preset !== "fit" ? preset : "";
    document.querySelectorAll("[data-cam]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.cam === preset));
    });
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
    // Orbit between opposite presets without crossing the model or rolling at a pole.
    const from = new THREE.Spherical().setFromVector3(this.camera.position.clone().sub(this.controls.target));
    const to = new THREE.Spherical().setFromVector3(targetCamPos.clone().sub(targetLookAt));
    const turn = to.theta - from.theta;
    this._flyAnim = {
      t0: performance.now(),
      dur: durationMs,
      from,
      to,
      turn: Math.atan2(Math.sin(turn), Math.cos(turn)),
      fromTgt: this.controls.target.clone(),
      toTgt: targetLookAt.clone(),
    };
  }

  focusNote(note) {
    this.setActiveNoteId(note?.id || null);
    if (!note?.pin) return;
    this.markPreset(null);
    if (note.pin.camera?.pos && note.pin.camera?.target) {
      const pose = note.pin.camera;
      if (!this.isSliceMode) this.setSections(pose.sections);
      this.setProjection(pose.projection === "orthographic", pose.height);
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

    const rDot = Math.max(0.1, this.modelRadius * 0.009);
    const stemLen = Math.max(2.5, this.modelRadius * 0.055);
    const dotGeo = new THREE.SphereGeometry(rDot, 14, 14);

    const add3DPinStem = (cadPos, cadNormal, colorHex) => {
      const p3 = cadToThree(cadPos);
      const m = new THREE.Mesh(dotGeo, new THREE.MeshBasicMaterial({ color: colorHex, depthTest: false }));
      m.userData.anchor = p3;
      m.visible = this._retained(p3);
      m.position.copy(p3);
      m.renderOrder = 15;
      this.pin3DGroup.add(m);

      let tip3 = p3.clone();
      if (Array.isArray(cadNormal) && cadNormal.length === 3) {
        const n3 = cadToThree(cadNormal).normalize();
        tip3 = p3.clone().addScaledVector(n3, stemLen);
        const lineGeo = new THREE.BufferGeometry().setFromPoints([p3, tip3]);
        const line = new THREE.Line(lineGeo, new THREE.LineBasicMaterial({ color: colorHex, depthTest: false }));
        line.userData.anchor = p3;
        line.visible = this._retained(p3);
        line.renderOrder = 14;
        this.pin3DGroup.add(line);
      }
      return tip3;
    };

    // Saved numbered pins (Red for text Pin Notes, Violet for Pencil Sketch Notes)
    this.savedNotes.forEach((n, idx) => {
      if (!n.pin || !Array.isArray(n.pin.pos)) return;
      const isAct = n.id === this.activeNoteId;
      const isSketch = n.kind === "sketch" || Boolean(n.sketch?.file);
      const color = n.resolved ? 0x158163 : isSketch ? 0x7055c4 : n.pin.measure ? 0x935910 : 0xc14c38;
      const anchor3 = add3DPinStem(n.pin.pos, n.pin.normal, color);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className =
        "pin-marker" +
        (isSketch ? " sketch-pin" : n.pin.measure ? " measure-pin" : "") +
        (isAct ? " active" : "") +
        (n.resolved ? " resolved" : "");
      btn.append(element("span", "pin-number", String(idx + 1)));
      btn.title = `${isSketch ? "[笔绘草图]" : "[文本标记]"} #${idx + 1} ${n.text || ""}`;
      btn.setAttribute("aria-label", `查看${isSketch ? "笔绘草图" : " 3D 批注"} #${idx + 1}`);
      btn.dataset.threePos = JSON.stringify([anchor3.x, anchor3.y, anchor3.z]);
      btn.dataset.surfacePos = JSON.stringify(cadToThree(n.pin.pos).toArray());
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.focusNote(n);
        this.onSelectNotePin?.(n, idx);
      });
      this.overlayEl.appendChild(btn);
      this.pinHtmlNodes.set(n.id, btn);
    });

    // Draft pulsing pin (warm orange-red)
    if (this.draftPin && Array.isArray(this.draftPin.pos)) {
      const anchor3 = add3DPinStem(this.draftPin.pos, this.draftPin.normal, 0xea580c);
      const el = document.createElement("div");
      el.className = "pin-marker draft";
      el.append(icon("plus"));
      el.dataset.surfacePos = JSON.stringify(cadToThree(this.draftPin.pos).toArray());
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
      const clipped = this.clipPlanes.length && el.dataset.surfacePos &&
        !this._retained(new THREE.Vector3().fromArray(JSON.parse(el.dataset.surfacePos)));
      el.hidden = Boolean(behind || clipped);
      if (el.hidden) return;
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
      this.controls.target.lerpVectors(a.fromTgt, a.toTgt, s);
      this.camera.position.setFromSphericalCoords(
        THREE.MathUtils.lerp(a.from.radius, a.to.radius, s),
        THREE.MathUtils.lerp(a.from.phi, a.to.phi, s),
        a.from.theta + a.turn * s
      ).add(this.controls.target);
      if (rawT >= 1) this._flyAnim = null;
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this._drawAxes();
    this._updateOverlayProjections();
  }
}
