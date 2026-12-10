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
  return `(${fmtNum(pos[0], 1)}, ${fmtNum(pos[1], 1)}, ${fmtNum(pos[2], 1)}) mm`;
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
