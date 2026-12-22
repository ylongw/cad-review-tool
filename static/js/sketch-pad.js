/** Apple Pencil 2 / Touch / Mouse 2D Engineering Sketch Overlay for 3D CAD Viewport. */

import { showToast } from "./api.js";

const TOOL_LABELS = {
  pen: "自由圈画",
  arrow: "指向箭头",
  circle: "圆形/挖洞",
  rect: "矩形框/开槽",
};

export function describeSketchTools(tools) {
  if (!Array.isArray(tools) || !tools.length) return "笔绘草图";
  return tools.map((t) => TOOL_LABELS[t] || t).join(" + ");
}

export class SketchPad {
  constructor({ hostEl, canvasEl, stageEl, onStrokesChange, onRequestSave, onRequestExit }) {
    this.hostEl = hostEl;
    this.canvasEl = canvasEl;
    this.stageEl = stageEl;
    this.onStrokesChange = onStrokesChange;
    this.onRequestSave = onRequestSave;
    this.onRequestExit = onRequestExit;

    this.ctx = canvasEl.getContext("2d");
    this.active = false;
    this.tool = "pen"; // "pen" | "arrow" | "circle" | "rect"
    this.color = "#ff2d55";
    this.baseWidth = 3.6;

    // On iPad/touch devices, default to Pencil-draws / Finger-orbits (with palm rejection after 1st stroke)
    this.isTouchDevice =
      (navigator.maxTouchPoints || 0) > 1 || window.matchMedia?.("(pointer: coarse)")?.matches;
    this.fingerDrawMode = false;

    this.strokes = [];
    this.currentStroke = null;
    this._activePointerId = null;
    this._lastPalmToastAt = 0;

    this._resizeObserver = new ResizeObserver(() => this.resize());
    this._resizeObserver.observe(this.hostEl);

    this._bindEvents();
    this.resize();
  }

  setActive(on) {
    this.active = Boolean(on);
    this.canvasEl.hidden = !this.active;
    if (!this.active) {
      this._cancelActiveStroke();
    } else {
      this.resize();
      this.redraw();
    }
  }

  setTool(tool) {
    if (tool in TOOL_LABELS) {
      this.tool = tool;
    }
  }

  setColor(color) {
    if (typeof color === "string" && color.startsWith("#")) {
      this.color = color;
    }
  }

  setFingerDrawMode(on) {
    this.fingerDrawMode = Boolean(on);
  }

  hasStrokes() {
    return this.strokes.length > 0;
  }

  getStrokes() {
    return this.strokes;
  }

  undo() {
    if (!this.strokes.length) return false;
    this.strokes.pop();
    this.redraw();
    this.onStrokesChange?.(this.strokes);
    return true;
  }

  clear({ silent = false } = {}) {
    this._cancelActiveStroke();
    const had = this.strokes.length > 0;
    this.strokes = [];
    this.redraw();
    if (!silent && had) {
      this.onStrokesChange?.(this.strokes);
    }
  }

  resize() {
    const w = Math.max(1, this.hostEl.clientWidth);
    const h = Math.max(1, this.hostEl.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (this.canvasEl.width !== targetW || this.canvasEl.height !== targetH) {
      this.canvasEl.width = targetW;
      this.canvasEl.height = targetH;
    }
    this.redraw();
  }

  _cancelActiveStroke() {
    this.currentStroke = null;
    this._activePointerId = null;
  }

  _clientToNorm(clientX, clientY) {
    const rect = this.hostEl.getBoundingClientRect();
    const w = Math.max(1, rect.width);
    const h = Math.max(1, rect.height);
    return {
      nx: Math.max(0, Math.min(1, (clientX - rect.left) / w)),
      ny: Math.max(0, Math.min(1, (clientY - rect.top) / h)),
    };
  }

  _pressureScale(e) {
    if (e.pointerType === "pen" && typeof e.pressure === "number" && e.pressure > 0) {
      return Math.max(0.45, Math.min(1.85, 0.55 + e.pressure * 1.15));
    }
    return 1.0;
  }

  _bindEvents() {
    const host = this.hostEl;

    // Prevent iPadOS Safari native Scribble / text-loupe / scroll when Apple Pencil touches the canvas
    host.addEventListener(
      "touchstart",
      (e) => {
        if (!this.active) return;
        const hasStylus = Array.from(e.touches || []).some((t) => t.touchType === "stylus");
        if (hasStylus || this.fingerDrawMode || this.strokes.length > 0) {
          e.preventDefault();
        }
      },
      { passive: false, capture: true }
    );

    // Block accidental trackpad/wheel zoom once strokes exist so 2D ink stays locked to 3D frame
    host.addEventListener(
      "wheel",
      (e) => {
        if (this.active && this.strokes.length > 0) {
          e.preventDefault();
          e.stopImmediatePropagation();
        }
      },
      { passive: false, capture: true }
    );

    host.addEventListener(
      "pointerdown",
      (e) => {
        if (!this.active) return;
        const pType = e.pointerType || "mouse";

        if (pType === "touch") {
          if (!this.fingerDrawMode) {
            if (this.strokes.length === 0) {
              // 0 strokes yet: let fingers orbit/zoom the 3D model seamlessly before Pencil touches down!
              return;
            }
            // Strokes exist: palm rejection! Block touch so resting palm never rotates the 3D model
            e.preventDefault();
            e.stopImmediatePropagation();
            const now = performance.now();
            if (now - this._lastPalmToastAt > 4200) {
              this._lastPalmToastAt = now;
              showToast("已有笔迹（已防手掌误触锁视角），点「清空」可重新旋转");
            }
            return;
          }
          // Finger drawing explicitly enabled: only primary finger draws
          if (!e.isPrimary) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
          }
        } else if (pType === "mouse") {
          // Allow right-click / Alt+drag to orbit when no strokes exist yet
          if (e.button !== 0 || ((e.altKey || e.shiftKey) && this.strokes.length === 0)) {
            if (this.strokes.length > 0) {
              e.preventDefault();
              e.stopImmediatePropagation();
            }
            return;
          }
        }

        // Drawing pointer (Apple Pencil `pen`, primary mouse left-button, or finger when fingerDrawMode=true)
        e.preventDefault();
        e.stopImmediatePropagation();

        this._activePointerId = e.pointerId;
        try {
          host.setPointerCapture(e.pointerId);
        } catch (_) {}

        const pt = this._clientToNorm(e.clientX, e.clientY);
        const pScale = this._pressureScale(e);

        if (this.tool === "pen") {
          this.currentStroke = {
            tool: "pen",
            color: this.color,
            width: this.baseWidth,
            points: [{ nx: pt.nx, ny: pt.ny, p: pScale }],
          };
        } else {
          this.currentStroke = {
            tool: this.tool,
            color: this.color,
            width: this.baseWidth,
            start: { nx: pt.nx, ny: pt.ny },
            end: { nx: pt.nx, ny: pt.ny },
          };
        }
        this.redraw();
      },
      { capture: true }
    );

    host.addEventListener(
      "pointermove",
      (e) => {
        if (!this.active || this._activePointerId === null || e.pointerId !== this._activePointerId) return;
        if (!this.currentStroke) return;
        e.preventDefault();
        e.stopImmediatePropagation();

        const samples = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [e];
        const list = samples.length ? samples : [e];

        if (this.currentStroke.tool === "pen") {
          const pts = this.currentStroke.points;
          for (const ev of list) {
            const pt = this._clientToNorm(ev.clientX, ev.clientY);
            const last = pts[pts.length - 1];
            const dist = Math.hypot(pt.nx - last.nx, pt.ny - last.ny);
            if (dist < 0.0012) continue;
            pts.push({ nx: pt.nx, ny: pt.ny, p: this._pressureScale(ev) });
          }
        } else {
          const lastEv = list[list.length - 1];
          this.currentStroke.end = this._clientToNorm(lastEv.clientX, lastEv.clientY);
        }
        this.redraw();
      },
      { capture: true }
    );

    const finishStroke = (e) => {
      if (!this.active || this._activePointerId === null || e.pointerId !== this._activePointerId) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      try {
        if (host.hasPointerCapture?.(e.pointerId)) host.releasePointerCapture(e.pointerId);
      } catch (_) {}

      const st = this.currentStroke;
      this._cancelActiveStroke();
      if (!st) return;

      // Discard tiny accidental drag for shape tools (< ~1% viewport diagonal)
      if (st.tool !== "pen") {
        const d = Math.hypot(st.end.nx - st.start.nx, st.end.ny - st.start.ny);
        if (d < 0.012) {
          this.redraw();
          return;
        }
      }

      this.strokes.push(st);
      this.redraw();
      this.onStrokesChange?.(this.strokes);
    };

    host.addEventListener("pointerup", finishStroke, { capture: true });
    host.addEventListener("pointercancel", finishStroke, { capture: true });
  }

  redraw() {
    const ctx = this.ctx;
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;
    ctx.clearRect(0, 0, w, h);
    if (!this.strokes.length && !this.currentStroke) return;
    const all = this.currentStroke ? [...this.strokes, this.currentStroke] : this.strokes;
    this.drawStrokesToContext(ctx, w, h, all);
  }

  /** Render vector strokes crisply at any target resolution (live canvas or PNG export). */
  drawStrokesToContext(ctx, w, h, strokeList = this.strokes) {
    const scale = Math.max(1, Math.min(w, h) / 680);
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    for (const st of strokeList) {
      ctx.save();
      ctx.strokeStyle = st.color;
      ctx.fillStyle = st.color;
      ctx.shadowColor = "rgba(0, 0, 0, 0.58)";
      ctx.shadowBlur = Math.max(2, 4 * scale);
      const baseW = (st.width || this.baseWidth) * scale;

      if (st.tool === "pen") {
        this._drawPenStroke(ctx, w, h, st, baseW);
      } else if (st.tool === "arrow") {
        this._drawArrowStroke(ctx, w, h, st, baseW);
      } else if (st.tool === "circle") {
        this._drawCircleStroke(ctx, w, h, st, baseW);
      } else if (st.tool === "rect") {
        this._drawRectStroke(ctx, w, h, st, baseW);
      }
      ctx.restore();
    }

    ctx.restore();
  }

  _drawPenStroke(ctx, w, h, st, baseW) {
    const pts = st.points || [];
    if (!pts.length) return;
    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0].nx * w, pts[0].ny * h, Math.max(2, baseW * 0.65), 0, Math.PI * 2);
      ctx.fill();
      return;
    }

    // Smooth midpoint quadratic curve segments honoring Apple Pencil pressure per segment
    for (let i = 1; i < pts.length; i++) {
      const p0 = pts[i - 1];
      const p1 = pts[i];
      const x0 = p0.nx * w;
      const y0 = p0.ny * h;
      const x1 = p1.nx * w;
      const y1 = p1.ny * h;
      const prev = i >= 2 ? pts[i - 2] : p0;
      const mx0 = ((prev.nx + p0.nx) * 0.5) * w;
      const my0 = ((prev.ny + p0.ny) * 0.5) * h;
      const mx1 = (x0 + x1) * 0.5;
      const my1 = (y0 + y1) * 0.5;

      ctx.lineWidth = Math.max(1.5, baseW * ((p0.p + p1.p) * 0.5));
      ctx.beginPath();
      ctx.moveTo(i === 1 ? x0 : mx0, i === 1 ? y0 : my0);
      ctx.quadraticCurveTo(x0, y0, i === pts.length - 1 ? x1 : mx1, i === pts.length - 1 ? y1 : my1);
      ctx.stroke();
    }
  }

  _drawArrowStroke(ctx, w, h, st, baseW) {
    const x1 = st.start.nx * w;
    const y1 = st.start.ny * h;
    const x2 = st.end.nx * w;
    const y2 = st.end.ny * h;
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 2) return;

    const angle = Math.atan2(dy, dx);
    const headLen = Math.max(12, Math.min(34, baseW * 4.4, len * 0.42));
    const headSpread = Math.PI / 6.5;

    // Shorten shaft slightly so stroke cap doesn't poke past triangular tip
    const shaftEndX = x2 - Math.cos(angle) * (headLen * 0.62);
    const shaftEndY = y2 - Math.sin(angle) * (headLen * 0.62);

    ctx.lineWidth = baseW * 1.15;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(shaftEndX, shaftEndY);
    ctx.stroke();

    // Crisp filled arrowhead
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle - headSpread), y2 - headLen * Math.sin(angle - headSpread));
    ctx.lineTo(x2 - headLen * Math.cos(angle + headSpread), y2 - headLen * Math.sin(angle + headSpread));
    ctx.closePath();
    ctx.fill();

    // Small origin anchor dot
    ctx.beginPath();
    ctx.arc(x1, y1, baseW * 0.85, 0, Math.PI * 2);
    ctx.fill();
  }

  _drawCircleStroke(ctx, w, h, st, baseW) {
    const x1 = st.start.nx * w;
    const y1 = st.start.ny * h;
    const x2 = st.end.nx * w;
    const y2 = st.end.ny * h;
    const cx = (x1 + x2) * 0.5;
    const cy = (y1 + y2) * 0.5;
    const rx = Math.max(2, Math.abs(x2 - x1) * 0.5);
    const ry = Math.max(2, Math.abs(y2 - y1) * 0.5);

    ctx.lineWidth = baseW * 1.1;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.save();
    ctx.globalAlpha = 0.14;
    ctx.shadowBlur = 0;
    ctx.fill();
    ctx.restore();
    ctx.stroke();

    // Center crosshair so hole center is unmistakable
    const ch = Math.max(5, Math.min(12, Math.min(rx, ry) * 0.35));
    ctx.lineWidth = Math.max(1.5, baseW * 0.65);
    ctx.beginPath();
    ctx.moveTo(cx - ch, cy);
    ctx.lineTo(cx + ch, cy);
    ctx.moveTo(cx, cy - ch);
    ctx.lineTo(cx, cy + ch);
    ctx.stroke();
  }

  _drawRectStroke(ctx, w, h, st, baseW) {
    const x = Math.min(st.start.nx, st.end.nx) * w;
    const y = Math.min(st.start.ny, st.end.ny) * h;
    const rw = Math.max(2, Math.abs(st.end.nx - st.start.nx) * w);
    const rh = Math.max(2, Math.abs(st.end.ny - st.start.ny) * h);

    ctx.lineWidth = baseW * 1.1;
    ctx.save();
    ctx.globalAlpha = 0.12;
    ctx.shadowBlur = 0;
    ctx.fillRect(x, y, rw, rh);
    ctx.restore();
    ctx.strokeRect(x, y, rw, rh);
  }
}
