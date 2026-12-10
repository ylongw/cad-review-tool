/** Main application controller for cad-review-tool LAN 3D CAD Review Studio. */

import { $, apiJson, copyText, detectDeviceLabel, encodeRelPath, showToast } from "./api.js";
import { getResolvedScheme, initDialogs, initThemeToggle } from "./a11y.js";
import { CadViewer3D } from "./viewer3d.js";
import { CommentsPanel } from "./comments-panel.js";

const state = {
  info: null,
  projects: [],
  sectionFilter: "Active",
  searchQuery: "",
  currentProject: null,
  currentModel: null,
  currentBoundsMm: null,
  draftPin: null,
  notes: [],
  mode: "orbit",
};

let viewer = null;
let comments = null;

function setDrawerOpen(open) {
  $("studioShell").classList.toggle("drawer-open", open);
  $("drawerBackdrop").hidden = !open;
}

function setMode(mode) {
  state.mode = mode;
  viewer?.setMode(mode);
  document.querySelectorAll(".mode-btn").forEach((btn) => {
    const m = btn.dataset.mode;
    btn.classList.toggle("active", m === mode && m === "orbit");
    btn.classList.toggle("pin-active", m === mode && m === "pin");
    btn.classList.toggle("measure-active", m === mode && m === "measure");
  });
  if (mode !== "measure") {
    viewer?.clearMeasure();
  }
}

function activateInspectorTab(tabKey) {
  document.querySelectorAll(".insp-tab").forEach((t) => {
    const active = t.dataset.insp === tabKey;
    t.classList.toggle("active", active);
    t.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".insp-panel").forEach((p) => {
    p.hidden = p.id !== `inspPanel-${tabKey}`;
  });
}

function renderSectionChips() {
  const wrap = $("sectionChips");
  wrap.textContent = "";
  const sections = [...new Set(state.projects.map((p) => p.section))];
  if (sections.length <= 1) {
    state.sectionFilter = "ALL";
    return;
  }
  if (state.sectionFilter !== "ALL" && !sections.includes(state.sectionFilter)) {
    state.sectionFilter = sections[0];
  }
  const labels = { Active: "活跃项目", Archive: "归档", Downloads: "参考下载", Workspace: "工作区", ALL: "全部" };
  [...sections, "ALL"].forEach((sec) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip-btn" + (state.sectionFilter === sec ? " active" : "");
    btn.textContent = labels[sec] || sec;
    btn.addEventListener("click", () => {
      state.sectionFilter = sec;
      renderSectionChips();
      renderProjectsTree();
    });
    wrap.appendChild(btn);
  });
}

function renderProjectsTree() {
  const container = $("projectsTree");
  container.textContent = "";
  const q = state.searchQuery.trim().toLowerCase();

  const filtered = state.projects.filter((p) => {
    if (state.sectionFilter !== "ALL" && p.section !== state.sectionFilter) return false;
    if (!q) return true;
    if (p.name.toLowerCase().includes(q)) return true;
    return p.models.some((m) => m.name.toLowerCase().includes(q));
  });

  $("projectCountBadge").textContent = String(filtered.length);

  if (!filtered.length) {
    const empty = document.createElement("p");
    empty.className = "note-empty";
    empty.textContent = "未找到匹配的 3D 模型文件（支持 STEP / GLB / STL / XBF / 3MF）";
    container.appendChild(empty);
    return;
  }

  filtered.forEach((proj, idx) => {
    const details = document.createElement("details");
    details.className = "proj-group";
    const isCurrentProj = state.currentProject?.id === proj.id;
    details.open = isCurrentProj || (idx === 0 && !state.currentProject) || Boolean(q);

    const summary = document.createElement("summary");
    summary.className = "proj-summary";

    const nameSpan = document.createElement("span");
    nameSpan.className = "proj-name";
    nameSpan.textContent = proj.name;
    summary.appendChild(nameSpan);

    const metaRow = document.createElement("span");
    metaRow.className = "proj-meta-row";
    if (proj.note_count > 0) {
      const nb = document.createElement("span");
      nb.className = "pill-badge accent";
      nb.textContent = `📍${proj.note_count}`;
      metaRow.appendChild(nb);
    }
    const mb = document.createElement("span");
    mb.className = "pill-badge";
    mb.textContent = String(proj.model_count);
    metaRow.appendChild(mb);
    summary.appendChild(metaRow);
    details.appendChild(summary);

    const ul = document.createElement("ul");
    ul.className = "model-list";

    const modelsToShow = q
      ? proj.models.filter((m) => m.name.toLowerCase().includes(q) || proj.name.toLowerCase().includes(q))
      : proj.models;

    modelsToShow.forEach((m) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "model-item-btn" + (state.currentModel?.rel === m.rel ? " active" : "");

      const title = document.createElement("span");
      title.className = "model-item-name";
      title.textContent = m.name;
      btn.appendChild(title);

      const right = document.createElement("span");
      right.className = "proj-meta-row";
      if (m.note_count > 0) {
        const nc = document.createElement("span");
        nc.className = "pill-badge accent";
        nc.textContent = String(m.note_count);
        right.appendChild(nc);
      }
      const fmt = document.createElement("span");
      fmt.className = `fmt-tag ${m.format}`;
      fmt.textContent = m.format;
      right.appendChild(fmt);
      btn.appendChild(right);

      btn.addEventListener("click", () => {
        openModel(proj, m);
        setDrawerOpen(false);
      });

      li.appendChild(btn);
      ul.appendChild(li);
    });

    details.appendChild(ul);
    container.appendChild(details);
  });
}

function renderPartsList(parts) {
  const ul = $("partsList");
  ul.textContent = "";
  $("partsBadge").textContent = String(parts.length);

  if (!parts.length) {
    const li = document.createElement("li");
    li.className = "note-empty";
    li.textContent = "加载模型后显示所有零件，可单独隐藏/隔离检查内部细节。";
    ul.appendChild(li);
    return;
  }

  parts.forEach((part) => {
    const li = document.createElement("li");
    li.className = "part-row" + (part.visible ? "" : " hidden-part");

    const nameBtn = document.createElement("button");
    nameBtn.type = "button";
    nameBtn.className = "part-name-btn";
    nameBtn.textContent = part.name;
    nameBtn.title = "点击隔离查看此零件（再次点「全部显示」恢复）";
    nameBtn.addEventListener("click", () => {
      viewer.isolatePart(part.id);
      renderPartsList(viewer.partEntries);
      showToast(`已隔离显示：${part.name}`);
    });

    const eyeBtn = document.createElement("button");
    eyeBtn.type = "button";
    eyeBtn.className = "btn compact";
    eyeBtn.textContent = part.visible ? "隐藏" : "显示";
    eyeBtn.addEventListener("click", () => {
      viewer.setPartVisible(part.id, !part.visible);
      renderPartsList(viewer.partEntries);
    });

    li.appendChild(nameBtn);
    li.appendChild(eyeBtn);
    ul.appendChild(li);
  });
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

async function openModel(proj, model) {
  state.currentProject = proj;
  state.currentModel = model;
  state.currentBoundsMm = null;
  state.draftPin = null;
  comments.setDraftPin(null);

  // Sync URL hash for shareable LAN deep links (#file=...)
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("file", model.rel);
  window.history.replaceState(null, "", nextUrl);

  $("stageProjectCrumb").textContent = proj.name;
  $("stageModelTitle").textContent = model.name;
  $("stageBoundsBadge").hidden = true;
  $("stageEmpty").hidden = true;
  $("stageLoading").hidden = false;
  $("stageLoadingText").textContent =
    model.format === "step" || model.format === "stp" || model.format === "xbf"
      ? `正在转换并加载 ${model.name}（首次打开 STEP 需约 0.5–2 秒，后续秒开）…`
      : `正在加载 ${model.name}…`;

  const dlBtn = $("downloadModelBtn");
  dlBtn.hidden = false;
  dlBtn.href = `/api/raw/${encodeRelPath(model.rel)}?download=1`;

  renderProjectsTree();
  renderPreviewsGallery(proj);

  try {
    const viewUrl = `/api/model-view/${encodeRelPath(model.rel)}`;
    const [loadResult, notesData] = await Promise.all([
      viewer.loadModel(viewUrl, model.format),
      apiJson(`/api/notes?file=${encodeURIComponent(model.rel)}`),
    ]);

    state.currentBoundsMm = loadResult.cadBounds;
    state.notes = notesData.notes || [];
    viewer.setSavedNotes(state.notes);
    comments.render(state.notes, currentContextMeta());
  } catch (err) {
    showToast(`模型加载失败：${err.message}`);
    $("stageEmpty").hidden = false;
  } finally {
    $("stageLoading").hidden = true;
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
  renderSectionChips();
  renderProjectsTree();

  if (openInitial && state.projects.length) {
    const wantedRel = new URL(window.location.href).searchParams.get("file");
    if (wantedRel) {
      for (const proj of state.projects) {
        const hit = proj.models.find((m) => m.rel === wantedRel);
        if (hit) {
          state.sectionFilter = proj.section;
          renderSectionChips();
          await openModel(proj, hit);
          return;
        }
      }
    }
    const firstProj = state.projects.find((p) => p.section === state.sectionFilter) || state.projects[0];
    if (firstProj && firstProj.models.length) {
      await openModel(firstProj, firstProj.models[0]);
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
    ? "✅ 后端 STEP / XBF / 3MF → GLB 自动转换引擎已就绪（保留零件树与材质颜色）"
    : "⚠️ 未检测到 cad CLI，当前仅直接支持 GLB / STL 浏览";

  $("lanDialog").showModal();
}

async function bootstrap() {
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
      activateInspectorTab("notes");
      comments.focusInput();
      showToast(`已选中 3D 点 (${pin.pos[0]}, ${pin.pos[1]}, ${pin.pos[2]}) mm`);
    },
    onMeasureUpdate: (measurePin) => {
      state.draftPin = measurePin;
      comments.setDraftPin(measurePin);
      activateInspectorTab("notes");
      showToast(`两点距离 ${measurePin.measure.dist.toFixed(2)} mm，可直接写批注保存`);
    },
    onSelectNotePin: (note) => {
      activateInspectorTab("notes");
      comments.setActiveNote(note.id, { scrollIntoView: true });
    },
    onPartsReady: (parts) => renderPartsList(parts),
    onBoundsReady: (bounds) => {
      const badge = $("stageBoundsBadge");
      badge.hidden = false;
      badge.textContent = `${bounds[0]} × ${bounds[1]} × ${bounds[2]} mm`;
    },
  });
  viewer.setTheme(getResolvedScheme());

  comments = new CommentsPanel({
    onJumpNote: (note) => {
      viewer.focusNote(note);
      comments.setActiveNote(note.id);
    },
    onPickPinMode: () => {
      setMode(state.mode === "pin" ? "orbit" : "pin");
    },
    onClearDraftPin: () => {
      state.draftPin = null;
      viewer.setDraftPin(null);
      viewer.clearMeasure();
      comments.setDraftPin(null);
    },
    onSubmitNote: async ({ text, tag }) => {
      if (!state.currentModel) {
        showToast("请先选择一个 3D 模型");
        return;
      }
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
    onToggleResolved: async (note) => {
      if (!state.currentModel) return;
      try {
        const res = await apiJson(`/api/notes/${encodeURIComponent(note.id)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            file: state.currentModel.rel,
            resolved: !note.resolved,
          }),
        });
        state.notes = res.notes || [];
        viewer.setSavedNotes(state.notes);
        comments.render(state.notes, currentContextMeta());
      } catch (err) {
        showToast(`更新失败：${err.message}`);
      }
    },
    onDeleteNote: async (noteId) => {
      if (!state.currentModel) return;
      try {
        const res = await apiJson(
          `/api/notes/${encodeURIComponent(noteId)}?file=${encodeURIComponent(state.currentModel.rel)}`,
          { method: "DELETE" }
        );
        state.notes = res.notes || [];
        viewer.setSavedNotes(state.notes);
        comments.render(state.notes, currentContextMeta());
        showToast("已删除批注");
        loadProjects({ forceRescan: false, openInitial: false }).catch(() => {});
      } catch (err) {
        showToast(`删除失败：${err.message}`);
      }
    },
  });

  // Topbar & rail controls
  $("drawerToggleBtn").addEventListener("click", () => {
    const open = !$("studioShell").classList.contains("drawer-open");
    setDrawerOpen(open);
  });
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

  document.querySelectorAll(".insp-tab").forEach((tab) => {
    tab.addEventListener("click", () => activateInspectorTab(tab.dataset.insp));
  });

  document.querySelectorAll("[data-cam]").forEach((btn) => {
    btn.addEventListener("click", () => viewer.setCameraPreset(btn.dataset.cam, true));
  });

  $("edgesToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.showEdges;
    viewer.setEdgesVisible(next);
    e.currentTarget.classList.toggle("active-toggle", next);
  });
  $("xrayToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.xrayMode;
    viewer.setXray(next);
    e.currentTarget.classList.toggle("active-toggle", next);
  });
  $("wireToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.wireMode;
    viewer.setWireframe(next);
    e.currentTarget.classList.toggle("active-toggle", next);
  });
  $("gridToggleBtn").addEventListener("click", (e) => {
    const next = !viewer.showGrid;
    viewer.setGridVisible(next);
    e.currentTarget.classList.toggle("active-toggle", next);
  });
  $("pinsVisibleBtn").addEventListener("click", (e) => {
    const next = !viewer.showPins;
    viewer.setPinsVisible(next);
    e.currentTarget.classList.toggle("active-toggle", next);
  });

  $("showAllPartsBtn").addEventListener("click", () => {
    viewer.showAllParts();
    renderPartsList(viewer.partEntries);
  });

  $("searchInput").addEventListener("input", (e) => {
    state.searchQuery = e.target.value;
    renderProjectsTree();
  });

  $("rescanBtn").addEventListener("click", async () => {
    await loadProjects({ forceRescan: true, openInitial: false });
    showToast("已重新扫描项目目录");
  });

  $("lanInfoBtn").addEventListener("click", () => openLanDialog());

  // Keyboard shortcuts (ignored when typing in input/textarea)
  window.addEventListener("keydown", (e) => {
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    const typing = tag === "input" || tag === "textarea";
    if (e.key === "Escape") {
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
    if (k === "v") setMode("orbit");
    else if (k === "p") setMode(state.mode === "pin" ? "orbit" : "pin");
    else if (k === "m") setMode(state.mode === "measure" ? "orbit" : "measure");
    else if (k === "f") viewer.setCameraPreset("fit", true);
    else if (k === "1") viewer.setCameraPreset("iso", true);
    else if (k === "2") viewer.setCameraPreset("front", true);
    else if (k === "3") viewer.setCameraPreset("right", true);
    else if (k === "4") viewer.setCameraPreset("top", true);
    else if (k === "5") viewer.setCameraPreset("back", true);
    else if (k === "[") {
      $("studioShell").classList.toggle("left-collapsed");
      setTimeout(() => viewer.resize(), 40);
    } else if (k === "]") {
      $("studioShell").classList.toggle("right-collapsed");
      setTimeout(() => viewer.resize(), 40);
    } else if (k === "r") {
      loadProjects({ forceRescan: true, openInitial: false }).then(() => showToast("已重新扫描目录"));
    }
  });

  // Initial load
  try {
    state.info = await apiJson("/api/info");
    if (state.info.valid_tags) comments.setValidTags(state.info.valid_tags);
    await loadProjects({ forceRescan: false, openInitial: true });
  } catch (err) {
    showToast(`初始化失败：${err.message}`);
  }
}

bootstrap();
