/** API client, HTTPS + HTTP LAN Safari clipboard helper, device label, toast, and 3D coordinate formatters. */

export const $ = (id) => document.getElementById(id);

export function encodeRelPath(rel) {
  return String(rel || "")
    .split("/")
    .map(encodeURIComponent)
    .join("/");
}

export async function apiJson(url, opts) {
  const r = await fetch(url, opts);
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
}

export function detectDeviceLabel() {
  const ua = navigator.userAgent;
  if (/iPad|Macintosh.*Mobile/.test(ua) || (navigator.maxTouchPoints > 1 && /Mac/.test(ua))) return "iPad";
  if (/iPhone/.test(ua)) return "iPhone";
  return "Mac/Web";
}

export function fmtNum(v, digits = 1) {
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(digits) : "0.0";
}

export function formatCoord3D(pos) {
  if (!Array.isArray(pos) || pos.length !== 3) return "";
  return `(${fmtNum(pos[0], 2)}, ${fmtNum(pos[1], 2)}, ${fmtNum(pos[2], 2)}) mm`;
}

export function formatPinForAI(pin) {
  if (!pin || !Array.isArray(pin.pos)) return "";
  const partStr = pin.part ? `零件 \`${pin.part}\` ` : "";
  const coordStr = `@ (X=${fmtNum(pin.pos[0], 2)}, Y=${fmtNum(pin.pos[1], 2)}, Z=${fmtNum(pin.pos[2], 2)}) mm`;
  const normStr = Array.isArray(pin.normal)
    ? ` [法向 ${fmtNum(pin.normal[0], 2)}, ${fmtNum(pin.normal[1], 2)}, ${fmtNum(pin.normal[2], 2)}]`
    : "";
  let measStr = "";
  if (pin.measure && Array.isArray(pin.measure.p1) && Array.isArray(pin.measure.p2)) {
    const m = pin.measure;
    measStr = ` [测距 ${fmtNum(m.dist, 2)} mm: P1${formatCoord3D(m.p1)} → P2${formatCoord3D(m.p2)}, Δ=(${fmtNum(m.delta[0], 2)}, ${fmtNum(m.delta[1], 2)}, ${fmtNum(m.delta[2], 2)})]`;
  }
  return `${partStr}${coordStr}${normStr}${measStr}`;
}

export function formatSketchSummaryShort(sketch) {
  if (!sketch || typeof sketch !== "object") return "";
  const parts = [];
  if (Array.isArray(sketch.parts) && sketch.parts.length) {
    parts.push(`零件: ${sketch.parts.slice(0, 2).join(", ")}`);
  }
  if (sketch.bbox_mm && Array.isArray(sketch.bbox_mm.size) && Array.isArray(sketch.bbox_mm.center)) {
    const sz = sketch.bbox_mm.size;
    const c = sketch.bbox_mm.center;
    parts.push(`区域 ${fmtNum(sz[0], 1)}×${fmtNum(sz[1], 1)}×${fmtNum(sz[2], 1)} mm @ (${fmtNum(c[0], 1)}, ${fmtNum(c[1], 1)}, ${fmtNum(c[2], 1)})`);
  }
  if (Array.isArray(sketch.arrows) && sketch.arrows.length) {
    const a = sketch.arrows[0];
    const d = a.dir || [0, 0, 0];
    parts.push(`箭头×${sketch.arrows.length} 方向(${fmtNum(d[0], 2)}, ${fmtNum(d[1], 2)}, ${fmtNum(d[2], 2)}) 长 ${fmtNum(a.dist_mm, 1)} mm`);
  }
  return parts.join(" · ");
}

export function formatSketchForAI(note) {
  const sk = note?.sketch;
  if (!sk || typeof sk !== "object") return "";
  const segs = [];

  if (Array.isArray(sk.parts) && sk.parts.length) {
    segs.push(`零件 \`${sk.parts.join("`, `")}\``);
  }
  if (sk.bbox_mm && Array.isArray(sk.bbox_mm.min) && Array.isArray(sk.bbox_mm.max)) {
    const mn = sk.bbox_mm.min;
    const mx = sk.bbox_mm.max;
    const sz = sk.bbox_mm.size || [mx[0] - mn[0], mx[1] - mn[1], mx[2] - mn[2]];
    const ct = sk.bbox_mm.center || [(mn[0] + mx[0]) * 0.5, (mn[1] + mx[1]) * 0.5, (mn[2] + mx[2]) * 0.5];
    const normStr = Array.isArray(sk.dominant_normal)
      ? `, 主法向 [${fmtNum(sk.dominant_normal[0], 2)}, ${fmtNum(sk.dominant_normal[1], 2)}, ${fmtNum(sk.dominant_normal[2], 2)}]`
      : "";
    segs.push(
      `笔绘区域 X[${fmtNum(mn[0], 2)}~${fmtNum(mx[0], 2)}] Y[${fmtNum(mn[1], 2)}~${fmtNum(mx[1], 2)}] Z[${fmtNum(mn[2], 2)}~${fmtNum(mx[2], 2)}] mm (尺寸 ${fmtNum(sz[0], 1)}×${fmtNum(sz[1], 1)}×${fmtNum(sz[2], 1)} mm, 中心 @(${fmtNum(ct[0], 2)}, ${fmtNum(ct[1], 2)}, ${fmtNum(ct[2], 2)}) mm${normStr})`
    );
  }
  if (Array.isArray(sk.arrows) && sk.arrows.length) {
    sk.arrows.slice(0, 3).forEach((a, i) => {
      const f = a.from;
      const t = a.to;
      const d = a.dir || [0, 0, 0];
      const lbl = sk.arrows.length > 1 ? `指向箭头#${i + 1}` : "指向箭头";
      segs.push(
        `${lbl} @(${fmtNum(f[0], 1)}, ${fmtNum(f[1], 1)}, ${fmtNum(f[2], 1)})→@(${fmtNum(t[0], 1)}, ${fmtNum(t[1], 1)}, ${fmtNum(t[2], 1)}) mm (方向 [${fmtNum(d[0], 2)}, ${fmtNum(d[1], 2)}, ${fmtNum(d[2], 2)}], 长 ${fmtNum(a.dist_mm, 1)} mm)`
      );
    });
  }
  const filePath = sk.abs_path || sk.file;
  if (filePath) {
    segs.push(`草图文件 \`${filePath}\``);
  }
  return segs.join(" · ");
}

let toastTimer = null;
let lastToastMsg = "";

export function showToast(msg) {
  const el = $("toast");
  if (!el) return;
  clearTimeout(toastTimer);
  let out = msg;
  if (out === lastToastMsg) out += "\u00A0";
  lastToastMsg = out;
  el.textContent = "";
  el.classList.add("visible");
  requestAnimationFrame(() => {
    el.textContent = out;
  });
  toastTimer = setTimeout(() => {
    el.classList.remove("visible");
    el.textContent = "";
  }, 2500);
}

function legacyCopy(text) {
  const prevFocus = document.activeElement;
  const field = Object.assign(document.createElement("textarea"), { value: text });
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;inset-inline-start:0;opacity:0;font-size:16px;";
  document.body.append(field);
  field.focus({ preventScroll: true });
  field.select();
  field.setSelectionRange(0, text.length);
  try {
    return document.execCommand("copy");
  } catch (_) {
    return false;
  } finally {
    field.remove();
    prevFocus?.focus?.({ preventScroll: true });
  }
}

function openCopyFallback(text) {
  const dlg = $("copyFallbackDialog");
  const ta = $("copyFallbackText");
  if (!dlg || !ta) return;
  ta.value = text;
  dlg.showModal();
  ta.focus();
  ta.select();
  ta.setSelectionRange(0, text.length);
}

export function copyText(text, okMsg) {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showToast(okMsg),
      () => {
        if (legacyCopy(text)) showToast(okMsg);
        else openCopyFallback(text);
      }
    );
    return;
  }
  if (legacyCopy(text)) showToast(okMsg);
  else openCopyFallback(text);
}
