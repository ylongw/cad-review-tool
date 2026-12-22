/** Main application controller for cad-review-tool LAN 3D CAD Review Studio. */

import { $, apiJson, copyText, detectDeviceLabel, encodeRelPath, formatSketchForAI, showToast } from "./api.js";
import { getResolvedScheme, initDialogs, initThemeToggle, initToolbarFocusgroupFallback } from "./a11y.js";
import { CadViewer3D } from "./viewer3d.js";
import { CommentsPanel } from "./comments-panel.js";
import { SketchPad, describeSketchTools } from "./sketch-pad.js";

import { action, element, icon, initIcons } from "./icons.js";
import { loadReport } from "./report.js";

const state = {
  info: null,
  projects: [],
  sectionFilter: "Active",
  directoryView: false,
  navProjectId: null, // null = Level 1 (Projects List); string = Level 2+ (Inside Project)
  navFolderPath: "", // "" = Project Root; "STEP/v5_1" = Nested Subfolder
  currentProject: null,
  currentModel: null,
  currentBoundsMm: null,
  currentSliceInfo: null,
  currentSlicePlateIdx: 1,
  draftPin: null,
  draftSketchAnalysis: null,
  ghostNote: null,
  ghostIdx: -1,
  lightboxNote: null,
  lightboxIdx: -1,
  savingSketch: false,
  notes: [],
  mode: "orbit",
};

let viewer = null;
let comments = null;
let sketchPad = null;

function setDrawerOpen(open) {
  $("studioShell").classList.toggle("drawer-open", open);
  $("drawerBackdrop").hidden = !open;
  $("drawerToggleBtn").setAttribute("aria-expanded", String(open));
}

function hideSketchGhost() {
  state.ghostNote = null;
  state.ghostIdx = -1;
  $("sketchGhostOverlay").hidden = true;
  $("sketchGhostBar").hidden = true;
}

function showSketchGhost(note, idx) {
  if (!note?.sketch?.image_url) {
    hideSketchGhost();
    return;
  }
  state.ghostNote = note;
  state.ghostIdx = idx;
  $("sketchGhostImg").src = note.sketch.image_url;
  $("sketchGhostLabel").textContent = `对照笔绘草图 #${idx + 1}`;
  $("sketchGhostOverlay").hidden = false;
  $("sketchGhostBar").hidden = false;
}

function openSketchLightbox(note, idx) {
  if (!note?.sketch?.image_url) return;
  state.lightboxNote = note;
  state.lightboxIdx = idx;
  $("sketchLightboxTitle").textContent = `笔绘草图 #${idx + 1} · ${note.tag || "批注"}`;
  $("sketchLightboxImg").src = note.sketch.image_url;
  const geo = formatSketchForAI(note);
  $("sketchLightboxMeta").textContent = geo ? `${note.text}\n${geo}` : note.text || "";
  $("sketchLightboxDownloadBtn").href = `${note.sketch.image_url}&download=1`;
  $("sketchLightboxDialog").showModal();
}

function syncSketchDockState() {
  const has = Boolean(sketchPad?.hasStrokes());
  const busy = state.savingSketch;
  $("sketchUndoBtn").setAttribute("aria-disabled", String(!has || busy));
  $("sketchClearBtn").setAttribute("aria-disabled", String(!has || busy));
  $("sketchQuickSaveBtn").setAttribute("aria-disabled", String(!has || busy));
  $("sketchQuickSaveBtn").replaceChildren(icon("check"), element("span", "tool-label", busy ? "保存中…" : "保存"));
  $("sectionTools").inert = has;
  $("sketchViewBtn").setAttribute("aria-expanded", "false");
  $("sketchViewBtn").setAttribute("aria-disabled", String(has));
  $("viewportStage").classList.toggle("has-ink", has);
  if (state.mode === "sketch") {
    const hint = $("stageModeHint");
    hint.hidden = !has;
    hint.textContent = has ? "视角已锁定" : "";
  }
}

function refreshDraftSketchAnalysis() {
  if (!sketchPad || !viewer) return;
  const strokes = sketchPad.getStrokes();
  if (!strokes.length) {
    state.draftSketchAnalysis = null;
  } else {
    state.draftSketchAnalysis = viewer.analyzeSketchStrokes(strokes);
  }
  comments?.setDraftSketchStatus(state.draftSketchAnalysis);
  syncSketchDockState();
}

function setMode(mode) {
  if (mode === "sketch" && state.draftPin) clearDraftPin();
  if (state.mode === "sketch" && mode !== "sketch" && !comments.getInputText()) comments.clearInput();
  state.mode = mode;
  viewer?.setMode(mode);
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
  });

  const isSketch = mode === "sketch";
  if (isSketch) {
    hideSketchGhost();
    revealNotes();
    sketchPad?.setActive(true);
    $("sketchDock").hidden = false;
    comments?.setComposerMode("sketch");
    refreshDraftSketchAnalysis();
  } else {
    sketchPad?.setActive(false);
    sketchPad?.clear({ silent: true });
    state.draftSketchAnalysis = null;
    $("sketchDock").hidden = true;
    comments?.setComposerMode("pin");
    syncSketchDockState();
  }

  if (mode !== "measure") {
    viewer?.clearMeasure();
  }
}

async function submitSketchNote({ text, tag }) {
  if (!state.currentModel) {
    showToast("请先选择一个 3D 模型");
    return;
  }
  if (!sketchPad?.hasStrokes()) {
    showToast("请先用 Apple Pencil 或鼠标在模型上圈画后再保存");
    return;
  }
  if (state.savingSketch) return;

  const request = modelRequest;
  state.savingSketch = true;
  syncSketchDockState();

  try {
    const strokes = sketchPad.getStrokes();
    const { sketchMeta, anchorPin } = viewer.analyzeSketchStrokes(strokes);
    const shot = viewer.captureCompositedSketchPng((ctx, w, h) => sketchPad.drawStrokesToContext(ctx, w, h));
    sketchMeta.width = shot.width;
    sketchMeta.height = shot.height;

    let finalText = (text || "").trim();
    if (!finalText) {
      const toolDesc = describeSketchTools(sketchMeta.tools);
      if (sketchMeta.bbox_mm?.size) {
        const sz = sketchMeta.bbox_mm.size;
        finalText = `见笔绘草图（${toolDesc} · 区域约 ${sz[0].toFixed(1)}×${sz[1].toFixed(1)}×${sz[2].toFixed(1)} mm）`;
      } else {
        finalText = `见笔绘草图（${toolDesc}）`;
      }
    }

    const res = await apiJson("/api/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        file: state.currentModel.rel,
        kind: "sketch",
        text: finalText,
        tag,
        device: detectDeviceLabel(),
        pin: anchorPin,
        sketch: sketchMeta,
        sketch_image: shot.dataUrl,
      }),
    });

    if (request !== modelRequest) return;
    state.notes = res.notes || [];
    sketchPad.clear({ silent: true });
    state.draftSketchAnalysis = null;
    viewer.setSavedNotes(state.notes);
    comments.clearInput();
    comments.render(state.notes, currentContextMeta());
    comments.setDraftSketchStatus(null);
    if (res.note?.id) {
      viewer.setActiveNoteId(res.note.id);
      comments.setActiveNote(res.note.id, { scrollIntoView: true });
    }
    showToast("已保存笔绘草图（可手指旋转继续画下一条）");
    loadProjects({ forceRescan: false, openInitial: false }).catch(() => {});
  } catch (err) {
    showToast(`保存笔绘失败：${err.message}`);
  } finally {
    state.savingSketch = false;
    syncSketchDockState();
  }
}

function activateInspectorTab(tabKey) {
  document.querySelectorAll(".insp-tab").forEach((t) => {
    const active = t.dataset.insp === tabKey;
    t.tabIndex = active ? 0 : -1;
    t.setAttribute("aria-selected", String(active));
  });
  if (tabKey !== "parts") viewer.highlightPart(null);
  document.querySelectorAll(".insp-panel").forEach((p) => {
    p.hidden = p.id !== `inspPanel-${tabKey}`;
  });
}

const sections = { Active: "活跃项目", Archive: "归档", Downloads: "参考下载", Workspace: "工作区" };
const names = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const collapsedFolders = new Set();

function refreshFilters() {
  const select = $("sectionFilter");
  const available = [...new Set(state.projects.map((p) => p.section))];
  if (!available.includes(state.sectionFilter)) state.sectionFilter = "ALL";
  select.replaceChildren(new Option("全部项目", "ALL"), ...available.map((k) => new Option(sections[k] || k, k)));
  select.value = state.sectionFilter;
  $("kindFilter").hidden = !state.projects.some((p) => p.slice_count);
  if ($("kindFilter").hidden) $("kindFilter").value = "ALL";
}

function formatDuration(sec) {
  const minutes = Math.round(sec / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
}

function modifiedTime(seconds) {
  const date = new Date(seconds * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const year = date.getFullYear() === new Date().getFullYear() ? "" : date.getFullYear() + "-";
  const label = `${year}${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const time = element("time", "", label);
  time.dateTime = date.toISOString();
  time.title = "最近更新 " + date.toLocaleString();
  return time;
}

function setBreakableText(el, text) {
  el.replaceChildren();
  for (const part of text.split(/([_/])/)) {
    el.append(part);
    if (part === "_" || part === "/") el.append(document.createElement("wbr"));
  }
}

function openCount(count) {
  const badge = element("span", "open-count", String(count));
  badge.title = `${count} 条未解决批注`;
  badge.setAttribute("aria-label", badge.title);
  return badge;
}

function navigate(projectId = null, folder = "") {
  if (projectId !== state.navProjectId) {
    state.directoryView = false;
    collapsedFolders.clear();
  }
  state.navProjectId = projectId;
  state.navFolderPath = folder;
  $("searchInput").value = "";
  renderProjectsTree();
  $("projectsTree").scrollTop = 0;
}

function fileList(proj, files, showFolder = false) {
  const ul = element("ul", "model-list");
  for (const model of files) {
    const li = document.createElement("li");
    const button = element("button", "model-item-btn");
    const dateStr = new Date((model.mtime || 0) * 1000).toLocaleString();
    button.title = [model.rel, model.size_label, dateStr].filter(Boolean).join(" · ");
    if (state.currentModel?.rel === model.rel) {
      button.classList.add("active");
      button.setAttribute("aria-current", "true");
    }
    const main = element("span", "nav-drill-main");
    const title = element("span", "model-item-name");
    setBreakableText(title, model.name);
    main.append(title);
    if (showFolder && model.folder !== ".") main.append(element("span", "model-item-folder", model.folder));
    if (model.kind === "slice") button.append(icon("layers"));
    button.append(main);
    if (model.open_note_count) button.append(openCount(model.open_note_count));
    button.addEventListener("click", () => {
      setDrawerOpen(false);
      openModel(proj, model);
    });
    li.append(button);
    ul.append(li);
  }
  return ul;
}

function directoryButton(name, models, current, handler) {
  const button = element("button", "nav-drill-btn");
  button.classList.toggle("has-active", current);
  const main = element("span", "nav-drill-main");
  const title = element("span", "nav-drill-title");
  setBreakableText(title, name);
  main.append(title);
  const formats = [...new Set(models.map((m) => m.kind === "slice" ? "切片" : m.format.toUpperCase()))];
  const latest = models[0]?.mtime ? new Date(models[0].mtime * 1000).toLocaleString() : "";
  const openTotal = models.reduce((sum, m) => sum + (m.open_note_count || 0), 0);
  button.title = [name, `${models.length} 个文件 (${formats.join("/")})`, latest].filter(Boolean).join(" · ");
  const trailing = element("span", "nav-drill-trailing");
  if (openTotal) trailing.append(openCount(openTotal));
  trailing.append(element("span", "count", String(models.length)), icon("chevron"));
  button.append(main, trailing);
  button.addEventListener("click", handler);
  return button;
}

function renderFolders(container, proj, files) {
  const path = state.navFolderPath;
  const prefix = path ? path + "/" : "";
  const crumbs = element("nav", "breadcrumb");
  crumbs.setAttribute("aria-label", "当前目录");
  const segments = path ? path.split("/") : [];
  [proj.name, ...segments].forEach((name, index) => {
    const btn = element("button", "", name);
    btn.addEventListener("click", () => navigate(proj.id, segments.slice(0, index).join("/")));
    if (index) crumbs.append("/");
    crumbs.append(btn);
  });
  container.append(crumbs);
  const direct = [];
  const folders = new Map();
  for (const file of files) {
    const folder = file.folder === "." ? "" : file.folder;
    if (folder === path) direct.push(file);
    else if (folder.startsWith(prefix)) {
      const name = folder.slice(prefix.length).split("/")[0];
      if (!folders.has(name)) folders.set(name, []);
      folders.get(name).push(file);
    }
  }
  for (const [name, models] of folders) {
    const current = models.some((m) => m.rel === state.currentModel?.rel);
    const button = directoryButton(name, models, current, () => navigate(proj.id, prefix + name));
    button.title = proj.id + "/" + prefix + name;
    container.append(button);
  }
  container.append(fileList(proj, direct));
}

function renderFileGroups(container, proj, files, searching) {
  const groups = new Map();
  for (const file of files) {
    if (!groups.has(file.folder)) groups.set(file.folder, []);
    groups.get(file.folder).push(file);
  }
  for (const [folder, models] of groups) {
    const group = element("details", "file-group");
    group.open = searching || !collapsedFolders.has(folder);
    const summary = element("summary", "");
    summary.title = proj.id + "/" + folder;
    summary.append(icon("chevron"), folder === "." ? "根目录" : folder,
      element("span", "count", models.length));
    group.append(summary, fileList(proj, models));
    group.addEventListener("toggle", () => {
      if (searching || !group.isConnected) return;
      if (group.open) collapsedFolders.delete(folder);
      else collapsedFolders.add(folder);
    });
    container.append(group);
  }
}

function renderProjectsTree() {
  const container = $("projectsTree");
  const scroll = container.scrollTop;
  container.replaceChildren();
  const q = $("searchInput").value.trim().toLowerCase();
  const kind = $("kindFilter").value;
  const active = state.projects.find((p) => p.id === state.navProjectId);
  if (!active) state.navProjectId = null;
  setBreakableText($("railTitle"), active?.name || "项目");
  $("railTitle").title = active?.id || "按最近更新排序";
  $("searchInput").placeholder = "搜索…";
  $("sectionFilter").hidden = Boolean(active) || $("sectionFilter").length < 3;
  $("railBackBtn").hidden = !active;
  $("railBackBtn").title = state.navFolderPath ? "返回上一级目录" : "返回项目列表";
  $("railBackBtn").setAttribute("aria-label", $("railBackBtn").title);
  const toggle = $("folderViewBtn");
  toggle.hidden = !active;
  toggle.title = state.directoryView ? "切换分组视图" : "切换目录视图";
  toggle.setAttribute("aria-label", toggle.title);
  toggle.replaceChildren(icon(state.directoryView ? "list" : "folder"));
  let count = 0;
  for (const proj of active ? [active] : state.projects) {
    if (!active && state.sectionFilter !== "ALL" && proj.section !== state.sectionFilter) continue;
    const matches = !q || (!active && proj.name.toLowerCase().includes(q));
    const files = proj.models.filter((m) => (kind === "ALL" || m.kind === kind) &&
      (matches || (m.folder + "/" + m.name).toLowerCase().includes(q)));
    files.sort((a, b) => b.mtime - a.mtime || names.compare(b.name, a.name));
    if (!files.length) continue;
    if (active) {
      count = files.length;
      if (state.directoryView && !q) renderFolders(container, proj, files);
      else renderFileGroups(container, proj, files, Boolean(q));
    } else {
      count++;
      const button = directoryButton(proj.name, files, state.currentProject?.id === proj.id, () => navigate(proj.id));
      button.title = proj.id;
      container.append(button);
      if (q) container.append(fileList(proj, files, true));
    }
  }
  $("projectCountBadge").textContent = count;
  if (!count) container.append(element("p", "note-empty", "没有匹配的文件"));
  container.scrollTop = scroll;
}

function highlightRow(id) {
  const previous = $("partsList").querySelector(".highlighted");
  const row = id && document.getElementById("part-" + id);
  if (previous === row) return;
  previous?.classList.remove("highlighted");
  if (row) {
    row.classList.add("highlighted");
    if (!$("inspPanel-parts").hidden) row.scrollIntoView({ block: "nearest" });
  }
}

function renderPartsList(parts) {
  const ul = $("partsList");
  const query = $("partSearch").value.toLowerCase().trim();
  viewer.highlightPart(null);
  const scroll = ul.scrollTop;
  ul.replaceChildren();
  $("partsBadge").textContent = parts.length;
  for (const part of parts) {
    if (!part.name.toLowerCase().includes(query)) continue;
    const li = element("li", "part-row");
    li.id = "part-" + part.id;
    li.title = part.name;
    li.classList.toggle("hidden-part", !part.visible);
    if (part.readOnly) {
      li.append(icon("cube"), element("span", "part-name-btn", part.name));
    } else {
      const isolated = viewer.isolatedId === part.id;
      const isolate = () => {
        viewer.isolatePart(part.id);
        renderPartsList(parts);
      };
      const name = element("button", "part-name-btn");
      setBreakableText(name, part.name);
      name.title = part.name;
      name.addEventListener("click", isolate);
      const solo = action("fit", isolated ? "取消独显" : "独显", isolate);
      solo.setAttribute("aria-pressed", String(isolated));
      const eye = action(part.visible ? "eye" : "hidden", part.visible ? "隐藏" : "显示", () => {
        viewer.setPartVisible(part.id, !part.visible);
        renderPartsList(parts);
      });
      li.append(name, solo, eye);
      li.addEventListener("pointerenter", () => viewer.highlightPart(part.id));
      li.addEventListener("pointerleave", () => viewer.highlightPart(null));
      li.addEventListener("focusin", () => viewer.highlightPart(part.id));
      li.addEventListener("focusout", () => viewer.highlightPart(null));
    }
    ul.append(li);
  }
  if (!ul.children.length) ul.append(element("li", "note-empty", query ? "没有匹配的零件" : "当前文件没有零件"));
  ul.scrollTop = scroll;
}

function renderPreviewsGallery(proj) {
  const grid = $("previewsGrid");
  grid.textContent = "";
  const list = proj?.previews || [];
  $("previewsBadge").textContent = String(list.length);

  if (!list.length) {
    const p = document.createElement("p");
    p.className = "note-empty";
    p.style.gridColumn = "1 / -1";
    p.textContent = "当前项目 previews/ 目录下暂无静态渲染图。";
    grid.appendChild(p);
    return;
  }

  list.forEach((img) => {
    const a = document.createElement("a");
    a.className = "preview-thumb-card";
    a.href = `/api/raw/${encodeRelPath(img.rel)}`;
    a.target = "_blank";
    a.rel = "noopener";

    const el = document.createElement("img");
    el.loading = "lazy";
    el.src = `/api/raw/${encodeRelPath(img.rel)}`;
    el.alt = img.name;

    const cap = document.createElement("span");
    cap.textContent = img.name;

    a.appendChild(el);
    a.appendChild(cap);
    grid.appendChild(a);
  });
}

function showFeatures(visible) {
  $("sliceFeatureChips").hidden = !visible;
  $("featuresBtn").setAttribute("aria-expanded", String(visible));
}

function setSliceUiVisible(visible) {
  showFeatures(false);
  $("sliceAuditBar").hidden = !visible;
  $("sliceControlsBar").hidden = !visible;
  $("edgesToggleBtn").hidden = visible;
  $("xrayToggleBtn").hidden = visible;
  $("wireToggleBtn").hidden = visible;
  $("showAllPartsBtn").hidden = visible;
}

function renderSliceAuditBar(sliceInfo, activePlate) {
  const tabs = $("slicePlateTabs");
  tabs.textContent = "";
  const plates = sliceInfo.plates || [];
  plates.forEach((pl) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip-btn" + (pl.index === activePlate.index ? " active" : "");
    btn.textContent = plates.length > 1 ? `第 ${pl.index} 盘` : `共 1 盘`;
    btn.addEventListener("click", () => {
      if (pl.index !== state.currentSlicePlateIdx) {
        selectSlicePlate(pl.index);
      }
    });
    tabs.appendChild(btn);
  });

  const badges = $("sliceAuditBadges");
  badges.textContent = "";
  const addPill = (text, cls = "") => {
    const s = document.createElement("span");
    s.className = `audit-pill ${cls}`.trim();
    s.textContent = text;
    if (cls && cls !== "ok") s.prepend(icon("warning"));
    badges.appendChild(s);
    return s;
  };

  const a = activePlate.audit || {};
  if (a.has_floating_risk && Array.isArray(a.floating_issues) && a.floating_issues.length) {
    const first = a.floating_issues[0];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "audit-pill danger";
    btn.title = "点击跳转至悬空起始层并聚焦问题位置";
    btn.textContent = `悬空风险 (${a.floating_issues.length}处 · 第${first.layer}层) 定位`;
    btn.prepend(icon("warning"));
    btn.addEventListener("click", () => {
      syncLayerReadout(first.layer);
      if (Array.isArray(first.pos_mm) && first.pos_mm.length === 3) {
        viewer.focusNote({ id: null, pin: { pos: first.pos_mm } });
      }
      showToast(`已定位至第 ${first.layer} 层 (Z=${first.z_mm} mm)：${first.label || first.kind}`);
    });
    badges.appendChild(btn);
  } else {
    addPill("未检出悬空", "ok");
  }

  if (a.has_support) {
    addPill(`含支撑 ${a.support_extrusion_m}m`, "warn");
  } else {
    addPill("0 支撑", "ok");
  }

  if (a.has_brim) {
    addPill(`Brim (${a.brim_extrusion_m}m)`, "danger");
  } else {
    addPill("0 Brim", "ok");
  }

  if (a.is_outside) {
    addPill("超出热床", "danger");
  }

  if (a.ams_load_ok === false) {
    addPill("缺 AMS 上料", "danger");
  }

  if (activePlate.prediction_sec > 0) {
    addPill(`${formatDuration(activePlate.prediction_sec)}`);
  }
  if (activePlate.weight_g > 0) {
    addPill(`${activePlate.weight_g} g`);
  }
  addPill(`层数 ${activePlate.layer_count}`);

  // Filament color chips
  const fils = (activePlate.filaments || []).filter((f) => (f.used_g || 0) > 0 || (f.used_m || 0) > 0);
  if (fils.length) {
    const pill = document.createElement("span");
    pill.className = "audit-pill";
    fils.forEach((f) => {
      const dot = document.createElement("span");
      dot.className = "filament-dot";
      dot.style.backgroundColor = f.color || "#888";
      dot.title = `${f.type} ${f.used_g}g`;
      pill.appendChild(dot);
    });
    const txt = document.createElement("span");
    txt.textContent = fils.map((f) => f.type || "耗材").filter((v, i, arr) => arr.indexOf(v) === i).join("/");
    pill.appendChild(txt);
    badges.appendChild(pill);
  }

  const imgBtn = $("slicePlateImgBtn");
  imgBtn.hidden = !(activePlate.has_plate_img || activePlate.has_top_img);
}

function renderSliceFeatureChips(activePlate) {
  const wrap = $("sliceFeatureChips");
  wrap.textContent = "";
  const feats = activePlate.features || [];
  const visSet = viewer?.sliceState?.visibleFeatures;

  feats.forEach((f) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isOn = !visSet || visSet.has(f.id);
    btn.setAttribute("aria-pressed", String(isOn));
    btn.className = "feat-chip" + (isOn ? "" : " off");
    btn.dataset.featId = String(f.id);

    const sw = document.createElement("span");
    sw.className = "feat-swatch";
    sw.style.backgroundColor = f.color;
    btn.appendChild(sw);

    const lbl = document.createElement("span");
    lbl.textContent = `${f.label} ${f.extrusion_m}m`;
    btn.appendChild(lbl);

    btn.addEventListener("click", () => {
      const curOn = viewer.sliceState?.visibleFeatures.has(f.id);
      viewer.setSliceFeatureVisible(f.id, !curOn);
      document.querySelectorAll("[data-slice-focus]").forEach((b) => b.classList.remove("active"));
      renderSliceFeatureChips(activePlate);
    });
    wrap.appendChild(btn);
  });
}

function syncLayerReadout(layerNum) {
  const st = viewer?.sliceState;
  if (!st) return;
  const z = viewer.setSliceMaxLayer(layerNum);
  $("sliceLayerSlider").value = String(st.maxLayer);
  $("sliceLayerReadout").textContent = `第 ${st.maxLayer} / ${st.numLayers} 层 · Z ${Number(z).toFixed(2)} mm`;
}

function openPlateImageDialog() {
  const info = state.currentSliceInfo;
  const model = state.currentModel;
  if (!info || !model) return;
  const pl = (info.plates || []).find((p) => p.index === state.currentSlicePlateIdx) || info.plates?.[0];
  if (!pl) return;

  $("plateImgDialogTitle").textContent = `${model.name} · 第 ${pl.index} 盘摆盘预览`;
  const grid = $("plateImgGrid");
  grid.textContent = "";
  const relEnc = encodeRelPath(model.rel);

  const items = [];
  if (pl.has_plate_img) items.push(["等轴摆盘渲染图", `/api/slice-image/${relEnc}?plate=${pl.index}&kind=plate`]);
  if (pl.has_top_img) items.push(["顶视热床分布图", `/api/slice-image/${relEnc}?plate=${pl.index}&kind=top`]);

  items.forEach(([caption, url]) => {
    const card = document.createElement("div");
    card.className = "plate-img-card";
    const img = document.createElement("img");
    img.src = url;
    img.alt = caption;
    const cap = document.createElement("span");
    cap.textContent = caption;
    card.appendChild(img);
    card.appendChild(cap);
    grid.appendChild(card);
  });
  $("plateImgDialog").showModal();
}

let modelRequest;
let plateRequest;

function showFailure(message, retry) {
  $("stageLoading").hidden = true;
  $("stageEmpty").hidden = false;
  $("stageMessage").textContent = message;
  $("retryBtn").hidden = false;
  $("retryBtn").onclick = retry;
}

async function selectSlicePlate(plateIdx) {
  const info = state.currentSliceInfo;
  const model = state.currentModel;
  if (!info || !model) return;
  const pl = info.plates.find((p) => p.index === plateIdx) || info.plates[0];
  if (!pl) throw new Error("找不到可用的切片盘");
  plateRequest?.abort();
  plateRequest = new AbortController();
  const { signal } = plateRequest;
  state.currentSlicePlateIdx = pl.index;
  state.draftPin = null;
  comments.setDraftPin(null);
  sketchPad.clear();
  hideSketchGhost();
  renderSliceAuditBar(info, pl);
  $("stageEmpty").hidden = true;
  $("stageLoading").hidden = false;
  $("stageBoundsBadge").hidden = true;
  $("stageLoadingText").textContent = `正在渲染第 ${pl.index} 盘刀路 · ${pl.layer_count} 层`;
  try {
    const tpUrl = `/api/slice-toolpath/${encodeRelPath(model.rel)}?plate=${pl.index}`;
    const res = await viewer.loadSliceToolpath(tpUrl, pl, info.feature_palette, signal);
    if (signal.aborted) return;
    state.currentBoundsMm = res.cadBounds;
    const slider = $("sliceLayerSlider");
    slider.max = String(Math.max(1, res.numLayers));
    syncLayerReadout(res.numLayers);
    document.querySelectorAll("[data-slice-focus]").forEach((b) => {
      b.classList.toggle("active", b.dataset.sliceFocus === "all");
    });
    renderSliceFeatureChips(pl);
    viewer.setSavedNotes(state.notes);
    comments.render(state.notes, currentContextMeta());
    $("stageLoading").hidden = true;
  } catch (err) {
    if (!signal.aborted) showFailure("刀路加载失败 · " + err.message, () => selectSlicePlate(pl.index));
  }
}

async function openModel(proj, model) {
  modelRequest?.abort();
  plateRequest?.abort();
  modelRequest = new AbortController();
  const { signal } = modelRequest;
  state.currentProject = proj;
  state.currentModel = model;
  state.currentBoundsMm = null;
  state.currentSliceInfo = null;
  state.notes = [];
  state.draftPin = null;
  state.draftSketchAnalysis = null;
  hideSketchGhost();
  sketchPad.clear({ silent: true });
  viewer.clearModel();
  comments.clearInput();
  comments.setDraftPin(null);
  comments.setDraftSketchStatus(null);
  comments.render([], null);
  $("partSearch").value = "";
  renderPartsList([]);
  syncSketchDockState();
  const isSlice = model.kind === "slice";
  setSliceUiVisible(isSlice);
  $("slicePlateTabs").replaceChildren();
  $("sliceAuditBadges").replaceChildren();
  $("sliceFeatureChips").replaceChildren();
  $("slicePlateImgBtn").hidden = true;
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("file", model.rel);
  window.history.replaceState(null, "", nextUrl);
  document.title = model.name + " · CAD 审阅台";
  $("stageProjectCrumb").textContent = model.folder === "." ? proj.name : proj.name + " / " + model.folder;
  $("stageProjectCrumb").title = $("stageModelTitle").title = model.rel;
  setBreakableText($("stageModelTitle"), model.name);
  $("stageBoundsBadge").hidden = true;
  $("stageEmpty").hidden = true;
  $("stageLoading").hidden = false;
  const convert = !["glb", "stl"].includes(model.format);
  $("stageLoadingText").textContent = isSlice ? "解析切片…"
    : convert ? `转换 ${model.format.toUpperCase()}…` : "加载中…";
  $("downloadModelBtn").hidden = false;
  $("downloadModelBtn").href = `/api/raw/${encodeRelPath(model.rel)}?download=1`;
  renderProjectsTree();
  renderPreviewsGallery(proj);
  loadReport(model, signal).catch(() => {});
  try {
    const notes = apiJson(`/api/notes?file=${encodeURIComponent(model.rel)}`, { signal });
    if (isSlice) {
      const [sliceInfo, notesData] = await Promise.all([
        apiJson(`/api/slice-info/${encodeRelPath(model.rel)}`, { signal }), notes,
      ]);
      if (signal.aborted) return;
      state.currentSliceInfo = sliceInfo;
      state.notes = notesData.notes || [];
      await selectSlicePlate(sliceInfo.plates?.[0]?.index);
    } else {
      const viewUrl = `/api/model-view/${encodeRelPath(model.rel)}`;
      const [loadResult, notesData] = await Promise.all([viewer.loadModel(viewUrl, model.format, signal), notes]);
      if (signal.aborted) return;
      state.currentBoundsMm = loadResult.cadBounds;
      state.notes = notesData.notes || [];
      viewer.setSavedNotes(state.notes);
      comments.render(state.notes, currentContextMeta());
      $("stageLoading").hidden = true;
    }
  } catch (err) {
    if (signal.aborted) return;
    modelRequest.abort();
    viewer.clearModel();
    showFailure("加载失败 · " + err.message, () => openModel(proj, model));
  }
}

function currentContextMeta() {
  return {
    projectId: state.currentProject?.name || "",
    rel: state.currentModel?.rel || "",
    fileName: state.currentModel?.name || "",
    boundsMm: state.currentBoundsMm,
  };
}

async function loadProjects({ forceRescan = false, openInitial = false } = {}) {
  const data = forceRescan
    ? await apiJson("/api/rescan", { method: "POST" })
    : await apiJson("/api/projects");
  state.projects = data.projects || [];
  state.projects.sort((a, b) => b.latest_mtime - a.latest_mtime);
  refreshFilters();
  renderProjectsTree();

  if (openInitial && state.projects.length) {
    const wantedRel = new URL(window.location.href).searchParams.get("file");
    if (wantedRel) {
      for (const proj of state.projects) {
        const hit = proj.models.find((m) => m.rel === wantedRel);
        if (hit) {
          state.sectionFilter = proj.section;
          state.navProjectId = proj.id;
          state.navFolderPath = "";
          refreshFilters();
          await openModel(proj, hit);
          $("projectsTree").querySelector(".active")?.scrollIntoView({ block: "nearest" });
          return;
        }
      }
    }
    const firstProj = state.projects.find((p) => p.section === state.sectionFilter) || state.projects[0];
    if (firstProj && firstProj.models.length) {
      const firstModel = firstProj.models[0];
      state.navProjectId = firstProj.id;
      state.navFolderPath = "";
      await openModel(firstProj, firstModel);
    }
  }
}

async function openLanDialog() {
  const info = state.info || (await apiJson("/api/info"));
  state.info = info;
  const ul = $("lanUrlList");
  ul.textContent = "";

  const urls = info.urls || [];
  urls.forEach((u) => {
    const li = document.createElement("li");
    li.className = "lan-url-row";

    const code = document.createElement("code");
    const fullUrl = state.currentModel
      ? `${u}/?file=${encodeURIComponent(state.currentModel.rel)}`
      : u;
    code.textContent = fullUrl;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn compact";
    btn.textContent = "复制";
    btn.addEventListener("click", () => copyText(fullUrl, "已复制局域网访问链接"));

    li.appendChild(code);
    li.appendChild(btn);
    ul.appendChild(li);
  });

  $("lanConverterStatus").textContent = info.cad_converter_available
    ? "CAD 转换就绪 · STEP / XBF / 3MF"
    : "仅直读 GLB / STL";

  $("lanDialog").showModal();
}

function revealNotes() {
  $("studioShell").classList.remove("right-collapsed");
  activateInspectorTab("notes");
}

function clearDraftPin() {
  state.draftPin = null;
  viewer.setDraftPin(null);
  viewer.clearMeasure();
  comments.setDraftPin(null);
}

async function updateNote(note, changes) {
  const request = modelRequest;
  const file = state.currentModel.rel;
  const endpoint = "/api/notes/" + encodeURIComponent(note.id);
  try {
    const result = changes ? await apiJson(endpoint, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file, ...changes }),
    }) : await apiJson(endpoint + "?file=" + encodeURIComponent(file), { method: "DELETE" });
    if (request !== modelRequest) return false;
    if (state.ghostNote?.id === note.id) hideSketchGhost();
    state.notes = result.notes;
    viewer.setSavedNotes(state.notes);
    comments.render(state.notes, currentContextMeta());
    if (!changes) showToast("已删除批注");
    loadProjects().catch(() => {});
    return true;
  } catch (err) {
    showToast("更新失败 · " + err.message);
    return false;
  }
}

async function bootstrap() {
  initIcons();
  initDialogs();
  initThemeToggle({
    onThemeChange: (scheme) => viewer?.setTheme(scheme),
  });

  viewer = new CadViewer3D({
    hostEl: $("viewportCanvasHost"),
    overlayEl: $("pinOverlayLayer"),
    stageEl: $("viewportStage"),
    onPickPin: (pin) => {
      state.draftPin = pin;
      comments.setDraftPin(pin);
      if (matchMedia("(pointer: fine)").matches) $("noteInput").focus({ preventScroll: true });
    },
    onMeasureUpdate: (measurePin) => {
      if (!measurePin) {
        state.draftPin = null;
        viewer.setDraftPin(null);
        comments.setDraftPin(null);
        return;
      }
      state.draftPin = measurePin;
      comments.setDraftPin(measurePin);
      activateInspectorTab("notes");
      showToast(`两点距离 ${measurePin.measure.dist.toFixed(2)} mm，可直接写批注保存`);
    },
    onSelectNotePin: (note, idx) => {
      revealNotes();
      comments.setActiveNote(note.id, { scrollIntoView: true });
      if (note.kind === "sketch" || note.sketch?.image_url) {
        const realIdx = typeof idx === "number" ? idx : state.notes.findIndex((x) => x.id === note.id);
        showSketchGhost(note, Math.max(0, realIdx));
      } else {
        hideSketchGhost();
      }
    },
    onOrbitInteract: () => {
      if (state.ghostNote) hideSketchGhost();
    },
    onHoverPart: highlightRow,
    onPartsReady: (parts) => renderPartsList(parts),
    onBoundsReady: (bounds) => {
      const badge = $("stageBoundsBadge");
      badge.hidden = false;
      badge.textContent = `${bounds[0]} × ${bounds[1]} × ${bounds[2]} mm`;
    },
  });
  viewer.setTheme(getResolvedScheme());

  sketchPad = new SketchPad({
    hostEl: $("viewportCanvasHost"),
    canvasEl: $("sketchCanvas"),
    stageEl: $("viewportStage"),
    onStrokesChange: () => {
      refreshDraftSketchAnalysis();
    },
    onRequestSave: () => {
      submitSketchNote({ text: comments.getInputText(), tag: comments.getSelectedTag() });
    },
    onRequestExit: () => {
      setMode("orbit");
    },
  });
  initToolbarFocusgroupFallback($("sketchDock"));

  comments = new CommentsPanel({
    onJumpNote: (note, idx) => {
      if (state.mode === "sketch") setMode("orbit");
      viewer.focusNote(note);
      comments.setActiveNote(note.id);
      if (note.kind === "sketch" || note.sketch?.image_url) {
        const realIdx = typeof idx === "number" ? idx : state.notes.findIndex((x) => x.id === note.id);
        showSketchGhost(note, Math.max(0, realIdx));
      } else {
        hideSketchGhost();
      }
    },
    onOpenSketchLightbox: (note, idx) => {
      openSketchLightbox(note, idx);
    },
    onCompose: revealNotes,
    onCancel: () => {
      clearDraftPin();
      sketchPad.clear();
    },
    onClearDraftPin: clearDraftPin,
    onClearDraftSketch: () => {
      sketchPad.clear();
      showToast("已清空笔迹，现在可以旋转调整视角");
    },
    onSubmitSketch: async ({ text, tag }) => {
      await submitSketchNote({ text, tag });
    },
    onSubmitNote: async ({ text, tag }) => {
      if (!state.currentModel) {
        showToast("请先选择一个 3D 模型");
        return;
      }
      const request = modelRequest;
      try {
        const res = await apiJson("/api/notes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            file: state.currentModel.rel,
            text,
            tag,
            device: detectDeviceLabel(),
            pin: state.draftPin,
          }),
        });
        if (request !== modelRequest) return;
        state.notes = res.notes || [];
        state.draftPin = null;
        viewer.setDraftPin(null);
        viewer.clearMeasure();
        viewer.setSavedNotes(state.notes);
        comments.setDraftPin(null);
        comments.clearInput();
        comments.render(state.notes, currentContextMeta());
        if (res.note?.id) {
          viewer.setActiveNoteId(res.note.id);
          comments.setActiveNote(res.note.id, { scrollIntoView: true });
        }
        showToast("已保存 3D 批注");
        loadProjects({ forceRescan: false, openInitial: false }).catch(() => {});
      } catch (err) {
        showToast(`保存失败：${err.message}`);
      }
    },
    onToggleResolved: (note) => updateNote(note, { resolved: !note.resolved }),
    onEdit: updateNote,
    onDeleteNote: (id) => updateNote({ id }, null),
  });

  // Floating Apple Pencil Sketch Dock Controls
  document.querySelectorAll("[data-sketch-tool]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tool = btn.dataset.sketchTool;
      sketchPad.setTool(tool);
      document.querySelectorAll("[data-sketch-tool]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
    });
  });

  document.querySelectorAll("[data-sketch-color]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const color = btn.dataset.sketchColor;
      sketchPad.setColor(color);
      document.querySelectorAll("[data-sketch-color]").forEach((b) => {
        b.setAttribute("aria-pressed", String(b === btn));
      });
    });
  });

  $("sketchViewBtn").addEventListener("click", (event) => {
    if (sketchPad.hasStrokes()) return showToast("保存或清空笔迹后可切换视角");
    const button = event.currentTarget;
    button.setAttribute("aria-expanded", String(button.getAttribute("aria-expanded") !== "true"));
  });
  $("sketchFingerToggleBtn").addEventListener("click", (e) => {
    const next = !sketchPad.fingerDrawMode;
    sketchPad.setFingerDrawMode(next);
    const btn = e.currentTarget;
    btn.setAttribute("aria-pressed", String(next));
    btn.replaceChildren(icon("hand"), element("span", "tool-label", next ? "手绘开" : "手绘关"));
    syncSketchDockState();
    showToast(next ? "已开启手指绘制" : "已关闭手指绘制，可用 Apple Pencil 绘制");
  });

  $("sketchUndoBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    sketchPad.undo();
  });

  $("sketchClearBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    sketchPad.clear();
    showToast("已清空笔迹，现在可以旋转调整视角");
  });

  $("sketchQuickSaveBtn").addEventListener("click", (e) => {
    if (e.currentTarget.getAttribute("aria-disabled") === "true") return;
    submitSketchNote({ text: comments.getInputText(), tag: comments.getSelectedTag() });
  });

  $("sketchExitBtn").addEventListener("click", () => setMode("orbit"));

  // Ghost overlay & Sketch Lightbox Dialog actions
  $("sketchGhostHideBtn").addEventListener("click", () => hideSketchGhost());
  $("sketchGhostLightboxBtn").addEventListener("click", () => {
    if (state.ghostNote) openSketchLightbox(state.ghostNote, state.ghostIdx);
  });

  $("sketchLightboxJumpBtn").addEventListener("click", () => {
    const n = state.lightboxNote;
    const idx = state.lightboxIdx;
    $("sketchLightboxDialog").close();
    if (n) {
      if (state.mode === "sketch") setMode("orbit");
      viewer.focusNote(n);
      comments.setActiveNote(n.id, { scrollIntoView: true });
      showSketchGhost(n, idx);
    }
  });

  $("sketchLightboxCopyBtn").addEventListener("click", () => {
    if (state.lightboxNote) {
      comments.copySingleForAI(state.lightboxNote, state.lightboxIdx);
    }
  });

  // Topbar & rail controls
  $("helpBtn").addEventListener("click", () => $("helpDialog").showModal());
  $("sectionToggle").addEventListener("click", () => {
    if (!$("sectionSliders").childElementCount) {
      viewer.toggleSection("Z");
      return;
    }
    $("sectionSliders").hidden = !$("sectionSliders").hidden;
    $("sectionToggle").setAttribute("aria-expanded", String(!$("sectionSliders").hidden));
  });
  $("sectionReset").addEventListener("click", () => viewer.setSections());
  document.querySelectorAll("[data-axis]").forEach((btn) => {
    btn.addEventListener("click", () => viewer.toggleSection(btn.dataset.axis));
  });
  $("projectionBtn").addEventListener("click", () => {
    if (sketchPad.hasStrokes()) return showToast("保存或清空笔迹后可切换投影");
    hideSketchGhost();
    viewer.setProjection(!viewer.camera.isOrthographicCamera);
  });
  $("drawerToggleBtn").addEventListener("click", () => {
    const open = !$("studioShell").classList.contains("drawer-open");
    setDrawerOpen(open);
  });
  matchMedia("(min-width: 1280px)").addEventListener("change", () => setDrawerOpen(false));
  $("drawerBackdrop").addEventListener("click", () => setDrawerOpen(false));

  $("leftCollapseBtn").addEventListener("click", () => {
    $("studioShell").classList.toggle("left-collapsed");
    setTimeout(() => viewer.resize(), 40);
  });
  $("rightCollapseBtn").addEventListener("click", () => {
    $("studioShell").classList.toggle("right-collapsed");
    setTimeout(() => viewer.resize(), 40);
  });

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => setMode(btn.dataset.mode));
  });

  const tabs = [...document.querySelectorAll(".insp-tab")];
  tabs.forEach((tab, index) => {
    tab.addEventListener("keydown", (e) => {
      const choices = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 };
      if (!(e.key in choices)) return;
      e.preventDefault();
      const target = tabs[(choices[e.key] + tabs.length) % tabs.length];
      target.click();
      target.focus();
    });
    tab.addEventListener("click", () => activateInspectorTab(tab.dataset.insp));
  });

  $("viewSelect").addEventListener("change", (event) => {
    const preset = event.target.value;
    if (preset) document.querySelector(`[data-cam="${preset}"]`).click();
  });
  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.mode === "sketch" && sketchPad?.hasStrokes()) {
        showToast("已有笔迹，请先点「清空」或保存后再切换视角");
        return;
      }
      if (state.ghostNote) hideSketchGhost();
      viewer.setCameraPreset(btn.dataset.cam, true);
      $("sketchViewBtn").setAttribute("aria-expanded", "false");
    });
  });

  $("edgesToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.showEdges;
    viewer.setEdgesVisible(next);
    e.currentTarget.setAttribute("aria-pressed", String(next));
  });
  $("xrayToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.xrayMode;
    viewer.setXray(next);
    e.currentTarget.setAttribute("aria-pressed", String(next));
  });
  $("wireToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.wireMode;
    viewer.setWireframe(next);
    e.currentTarget.setAttribute("aria-pressed", String(next));
  });
  $("gridToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.showGrid;
    viewer.setGridVisible(next);
    e.currentTarget.setAttribute("aria-pressed", String(next));
  });
  $("pinsVisibleBtn").addEventListener("click", (e) => {
    const next = !viewer.showPins;
    viewer.setPinsVisible(next);
    e.currentTarget.setAttribute("aria-pressed", String(next));
  });

  $("showAllPartsBtn").addEventListener("click", () => {
    viewer.showAllParts();
    renderPartsList(viewer.partEntries);
  });

  $("railBackBtn").addEventListener("click", () => {
    if (!state.navFolderPath) navigate();
    else navigate(state.navProjectId, state.navFolderPath.split("/").slice(0, -1).join("/"));
  });
  $("folderViewBtn").addEventListener("click", () => {
    state.directoryView = !state.directoryView;
    navigate(state.navProjectId);
  });
  $("sectionFilter").addEventListener("change", (event) => {
    state.sectionFilter = event.target.value;
    renderProjectsTree();
    $("projectsTree").scrollTop = 0;
  });
  $("kindFilter").addEventListener("change", () => {
    state.navFolderPath = "";
    renderProjectsTree();
    $("projectsTree").scrollTop = 0;
  });
  $("partSearch").addEventListener("input", () => renderPartsList(viewer.partEntries));
  $("searchInput").addEventListener("input", () => {
    renderProjectsTree();
    $("projectsTree").scrollTop = 0;
  });

  $("rescanBtn").addEventListener("click", async () => {
    try {
      await loadProjects({ forceRescan: true, openInitial: !state.currentModel });
      showToast("已重新扫描项目目录");
    } catch (error) {
      showToast("扫描失败 · " + error.message);
    }
  });

  $("lanInfoBtn").addEventListener("click", () => openLanDialog());

  // Slicer layer scrubber, focus filters, and plate thumbnail modal
  $("featuresBtn").addEventListener("click", () => showFeatures($("sliceFeatureChips").hidden));
  document.addEventListener("pointerdown", (event) => {
    if (!$("sliceFeatureChips").hidden && !event.target.closest("#featuresBtn, #sliceFeatureChips")) showFeatures(false);
  });
  $("sliceLayerSlider").addEventListener("input", (e) => {
    syncLayerReadout(Number(e.target.value));
  });
  $("sliceLayerPrevBtn").addEventListener("click", () => {
    if (!viewer?.sliceState) return;
    syncLayerReadout(viewer.sliceState.maxLayer - 1);
  });
  $("sliceLayerNextBtn").addEventListener("click", () => {
    if (!viewer?.sliceState) return;
    syncLayerReadout(viewer.sliceState.maxLayer + 1);
  });
  $("slicePlateImgBtn").addEventListener("click", () => openPlateImageDialog());

  document.querySelectorAll("[data-slice-focus]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.sliceFocus;
      document.querySelectorAll("[data-slice-focus]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      viewer.setSliceFocusMode(mode);
      const pl = (state.currentSliceInfo?.plates || []).find((p) => p.index === state.currentSlicePlateIdx);
      if (pl) {
        if (mode === "support" && !pl.audit?.has_support) showToast("本盘未检测到任何支撑路径");
        else if (mode === "brim" && !pl.audit?.has_brim) showToast("本盘未检测到任何 Brim 粘附片路径");
        else if (mode === "overhang" && !pl.audit?.has_overhang) showToast("本盘未检测到悬垂/桥接路径");
        renderSliceFeatureChips(pl);
      }
    });
  });

  // Keyboard shortcuts (ignored when typing in input/textarea)
  window.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || document.querySelector("dialog[open]")) return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea" || tag === "select" || e.target.isContentEditable;
    if (e.key === "Escape" && !$("sliceFeatureChips").hidden) {
      showFeatures(false);
      $("featuresBtn").focus();
      return;
    }
    if (e.key === "Escape" && $("studioShell").classList.contains("drawer-open")) {
      setDrawerOpen(false);
      return;
    }
    if (e.key === "Escape" && e.target.closest(".note-editor")) {
      e.target.form.querySelector("button[type=button]").click();
      return;
    }
    if (e.key === "Escape") {
      if (state.ghostNote) hideSketchGhost();
      if (state.mode !== "orbit") setMode("orbit");
      if (state.draftPin) {
        state.draftPin = null;
        viewer.setDraftPin(null);
        comments.setDraftPin(null);
      }
      viewer.clearMeasure();
      return;
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "?") $("helpBtn").click();
    else if (k === "v") setMode("orbit");
    else if (k === "p") setMode(state.mode === "pin" ? "orbit" : "pin");
    else if (k === "s") setMode(state.mode === "sketch" ? "orbit" : "sketch");
    else if (k === "m") setMode(state.mode === "measure" ? "orbit" : "measure");
    else if (["f", "1", "2", "3", "4", "5", "6"].includes(k)) {
      if (state.mode === "sketch" && sketchPad?.hasStrokes()) {
        showToast("已有笔迹，请先点「清空」或保存后再切换视角");
        return;
      }
      if (state.ghostNote) hideSketchGhost();
      const map = { f: "fit", 1: "iso", 2: "front", 3: "right", 4: "top", 5: "back", 6: "bottom" };
      viewer.setCameraPreset(map[k], true);
    }
    else if (k === "[") {
      $(matchMedia("(max-width: 1279px)").matches ? "drawerToggleBtn" : "leftCollapseBtn").click();
    } else if (k === "]") {
      $("rightCollapseBtn").click();
    } else if (k === "r") {
      $("rescanBtn").click();
    }
  });

  activateInspectorTab("notes");
  setMode("orbit");
  await initialize();
}

async function initialize() {
  try {
    state.info = await apiJson("/api/info");
    if (state.info.valid_tags) comments.setValidTags(state.info.valid_tags);
    await loadProjects({ forceRescan: false, openInitial: true });
    if (!state.projects.length) $("stageEmpty").hidden = false;
  } catch (err) {
    showFailure("初始化失败 · " + err.message, initialize);
  }
}

bootstrap().catch((err) => showFailure("视口初始化失败 · " + err.message, () => location.reload()));
