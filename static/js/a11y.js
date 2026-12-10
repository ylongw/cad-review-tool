/** Theme toggle (modern dark-mode-toggle guide), light-dismiss <dialog> Safari fallback, and keyboard shortcuts. */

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
    // Never remove stored override here (per dark-mode-toggle guidance); only notify canvas if following system
    if (!getStoredScheme()) {
      onThemeChange?.(getSystemScheme());
    }
  });
}

export function initDialogs() {
  const supportsClosedBy = "closedBy" in HTMLDialogElement.prototype;

  document.querySelectorAll("dialog.modal-dialog").forEach((dlg) => {
    dlg.querySelectorAll("[data-close-dialog]").forEach((btn) => {
      btn.addEventListener("click", () => dlg.close());
    });

    // Mandatory Safari / older browser light-dismiss fallback for <dialog closedby="any">
    if (!supportsClosedBy) {
      dlg.addEventListener("click", (event) => {
        if (event.target !== dlg) return;
        const rect = dlg.getBoundingClientRect();
        const inside =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!inside) dlg.close();
      });
    }
  });
}
