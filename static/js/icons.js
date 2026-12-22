/** Shared 24-unit outlines. Only the paths in this module are rendered. */
const paths = {
  cube: "M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5 M12 12v10",
  layers: "M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5",
  orbit: "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0Z M8 7C4 7 1 8 1.5 10c1 4 17 10 20 6 1.3-1.7-1-4-3-5",
  pin: "M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z M15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  pen: "m3 16 13-13a2 2 0 0 1 3 0l2 2a2 2 0 0 1 0 3L8 21l-6 1z M14 5l5 5 M3 16l5 5",
  ruler: "M2 15 15 2l7 7L9 22Z M6 11l3 3 M9 8l2 2 M12 5l3 3",
  wifi: "M2 8a16 16 0 0 1 20 0 M5.5 12a10.5 10.5 0 0 1 13 0 M9 16a5 5 0 0 1 6 0 M12 20v-.5",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0 M12 1v2m0 18v2M1 12h2m18 0h2M4 4l1.5 1.5M18.5 18.5 20 20 M4 20l1.5-1.5M18.5 5.5 20 4",
  moon: "M20.8 14A9 9 0 0 1 10 3.2 9 9 0 1 0 20.8 14Z",
  refresh: "M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6 M4 14a8 8 0 0 0 14 4l3-3m0 6v-6h-6",
  download: "M12 3v12m-5-5 5 5 5-5 M3 15v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4",
  picture: "M4 3h16a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM3 17l5-5 4 4 4-5 5 6 M9 8a1 1 0 1 1-2 0 1 1 0 1 1 2 0",
  copy: "M9 8h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z M3 16V5a2 2 0 0 1 2-2h11",
  target: "M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM12 1v6m0 10v6M1 12h6m10 0h6",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7",
  check: "m4 12 5 5L20 6",
  undo: "M9 4 3 10l6 6 M3 10h12a6 6 0 0 1 6 6v3",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9 9a3 3 0 1 1 4 3c-1 .5-1 1-1 2m0 3v.3",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 5.5 5 5",
  left: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM9 4v16",
  right: "M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM15 4v16",
  back: "M20 12H4m7-7-7 7 7 7",
  chevron: "m9 5 7 7-7 7",
  close: "M5 5l14 14M5 19 19 5",
  plus: "M4 12h16M12 4v16",
  minus: "M4 12h16",
  arrow: "M4 20 20 4 M5 4h15v15",
  circle: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Z",
  rect: "M3 5h18v14H3z",
  folder: "M2 6a2 2 0 0 1 2-2h5l3 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z M2 10h20",
  list: "M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5",
  note: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2Z M8 9h8m-8 4h5",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12Z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z",
  hidden: "M3 3l18 18M9 5.5A10 10 0 0 1 12 5c6 0 10 7 10 7l-3 4M5 8l-3 4s4 7 10 7q2 0 4-1",
  grid: "M3 3h18v18H3zM3 9h18M3 15h18M9 3v18M15 3v18",
  wire: "M12 2 21 7v10l-9 5-9-5V7z M3 7l18 10M21 7 3 17M12 2v20",
  edges: "M3 9h12v12H3z M3 9l6-6h12v12l-6 6 M15 9l6-6",
  xray: "M15 9a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Z M22 15a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0Z",
  section: "M5 8V5l7-3 7 3v3M5 16v3l7 3 7-3v-3M2 12l10-4 10 4-10 4Z M12 16v6",
  flip: "M3 7h16l-4-4M21 17H5l4 4",
  fit: "M3 9V3h6m6 0h6v6m0 6v6h-6m-6 0H3v-6 M8 8h8v8H8z",
  perspective: "M3 3l18 5v8L3 21z M9 5v14 M15 7v10 M3 12h18",
  shield: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6z M8 12l3 3 5-6",
  warning: "M12 3 1 21h22z M12 9v5m0 3v.2",
  hand: "M7 12V5a1.5 1.5 0 0 1 3 0v6-8a1.5 1.5 0 0 1 3 0v8-6a1.5 1.5 0 0 1 3 0v7-4a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-13 4l-4-6q0-3 3-1l2 2Z",
};

export function icon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("icon");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[name]);
  svg.append(path);
  return svg;
}

export function initIcons() {
  document.querySelectorAll("[data-icon]").forEach((el) => {
    el.prepend(icon(el.dataset.icon));
    if (el.title && !el.textContent.trim()) el.setAttribute("aria-label", el.title);
  });
}

export function element(tag, className, text = "") {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

export function action(name, title, handler, label = "") {
  const button = element("button", "icon-btn");
  button.type = "button";
  button.title = title;
  button.setAttribute("aria-label", title);
  button.append(icon(name), label);
  button.addEventListener("click", handler);
  return button;
}
