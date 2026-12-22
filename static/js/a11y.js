/** Theme toggle (modern dark-mode-toggle), animated top-layer <dialog> fallback, and toolbar roving tabindex. */

import { $ } from "./api.js";

const STORAGE_KEY = "cad-review-color-scheme";

function getSystemScheme() {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function getStoredScheme() {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch (_) {
    return null;
  }
}

export function getResolvedScheme() {
  return getStoredScheme() || getSystemScheme();
}

function applySchemeMeta(stored) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = stored || "light dark";
}

export function initThemeToggle({ onThemeChange } = {}) {
  const btn = $("themeToggleBtn");
  if (!btn) return;

  btn.addEventListener("click", () => {
    const currentRendered = getResolvedScheme();
    const target = currentRendered === "dark" ? "light" : "dark";
    const sys = getSystemScheme();
    let nextStored = null;

    if (target !== sys) {
      nextStored = target;
      try {
        localStorage.setItem(STORAGE_KEY, target);
      } catch (_) {}
    } else {
      try {
        localStorage.removeItem(STORAGE_KEY);
      } catch (_) {}
    }
    applySchemeMeta(nextStored);
    onThemeChange?.(target);
  });

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY) {
      const next = e.newValue === "light" || e.newValue === "dark" ? e.newValue : null;
      applySchemeMeta(next);
      onThemeChange?.(getResolvedScheme());
    }
  });

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (!getStoredScheme()) {
      applySchemeMeta(null);
      onThemeChange?.(getSystemScheme());
    }
  });
}

let supportsDisplayTransition;
function canTransitionDisplay() {
  if (supportsDisplayTransition !== undefined) return supportsDisplayTransition;
  if (!window.CSS?.supports?.("transition-behavior", "allow-discrete") || !document.body) {
    return false;
  }
  const probe = document.createElement("div");
  probe.style.cssText = "transition: display 1s allow-discrete !important; display: block;";
  document.body.appendChild(probe);
  getComputedStyle(probe).display;
  probe.style.display = "none";
  supportsDisplayTransition = getComputedStyle(probe).display === "block";
  probe.remove();
  return supportsDisplayTransition;
}

function supportsTopLayerExit() {
  return Boolean(window.CSS?.supports?.("overlay", "auto") && canTransitionDisplay());
}

export async function closeTopLayer(dlg) {
  if (!dlg || !dlg.open) return;
  if (!supportsTopLayerExit()) {
    dlg.setAttribute("data-closing", "");
    const anims = dlg.getAnimations({ subtree: true });
    if (anims.length > 0) {
      await Promise.race([
        Promise.allSettled(anims.map((a) => a.finished)),
        new Promise((r) => setTimeout(r, 400)),
      ]);
    }
    if (!dlg.hasAttribute("data-closing")) return;
    dlg.removeAttribute("data-closing");
  }
  if (dlg.open) dlg.close();
}

export function initDialogs() {
  const supportsClosedBy = "closedBy" in HTMLDialogElement.prototype;

  const isOutside = (event, dlg) => {
    const r = dlg.getBoundingClientRect();
    return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
  };

  document.querySelectorAll("dialog.modal-dialog").forEach((dlg) => {
    dlg.querySelectorAll("[data-close-dialog]").forEach((btn) => {
      btn.addEventListener("click", () => closeTopLayer(dlg));
    });

    dlg.addEventListener("cancel", (event) => {
      if (!supportsTopLayerExit()) {
        event.preventDefault();
        closeTopLayer(dlg);
      }
    });

    if (!supportsClosedBy && dlg.getAttribute("closedby") === "any") {
      let pressedOutside = false;
      dlg.addEventListener("pointerdown", (event) => {
        pressedOutside = isOutside(event, dlg);
      });
      dlg.addEventListener("pointerup", (event) => {
        if (pressedOutside && isOutside(event, dlg)) closeTopLayer(dlg);
        pressedOutside = false;
      });
    }
  });
}

/** Roving tabindex fallback for role="toolbar" focusgroup="toolbar wrap" when native focusgroup is unavailable. */
export function initToolbarFocusgroupFallback(toolbarEl) {
  if (!toolbarEl || "focusGroup" in HTMLElement.prototype) return;

  const getItems = () => Array.from(toolbarEl.querySelectorAll("button, a[href], [tabindex]"));
  const items = getItems();
  if (!items.length) return;
  items.forEach((b, i) => {
    b.tabIndex = i === 0 ? 0 : -1;
  });

  toolbarEl.addEventListener("focusin", ({ target }) => {
    const cur = getItems();
    if (cur.includes(target)) {
      cur.forEach((b) => {
        b.tabIndex = b === target ? 0 : -1;
      });
    }
  });

  toolbarEl.addEventListener("keydown", (event) => {
    const cur = getItems().filter((item) => item.getClientRects().length);
    const idx = cur.indexOf(document.activeElement);
    if (idx < 0) return;
    const vertical = toolbarEl.getAttribute("aria-orientation") === "vertical";
    const rtl = getComputedStyle(toolbarEl).direction === "rtl";
    const steps = vertical
      ? { ArrowDown: 1, ArrowUp: -1 }
      : { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 };
    let nextIdx = -1;
    if (event.key in steps) {
      nextIdx = (idx + steps[event.key] + cur.length) % cur.length;
    } else if (event.key === "Home") {
      nextIdx = 0;
    } else if (event.key === "End") {
      nextIdx = cur.length - 1;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      cur[nextIdx].focus();
    }
  });
}
