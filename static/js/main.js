/** Main application controller for cad-review-tool LAN 3D CAD Review Studio. */

import { $, apiJson, copyText, detectDeviceLabel, encodeRelPath, showToast } from "./api.js";
import { getResolvedScheme, initDialogs, initThemeToggle } from "./a11y.js";
import { CadViewer3D } from "./viewer3d.js";
import { CommentsPanel } from "./comments-panel.js";

const state = {
  info: null,
  projects: [],
  sectionFilter: "Active",
  kindFilter: "ALL", // "ALL" | "model" | "slice"
  searchQuery: "",
  currentProject: null,
  currentModel: null,
  currentBoundsMm: null,
  currentSliceInfo: null,
  currentSlicePlateIdx: 1,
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

function renderKindChips() {
  const wrap = $("kindChips");
  if (!wrap) return;
  wrap.textContent = "";
  const hasSlices = state.projects.some((p) => (p.slice_count || 0) > 0);
  if (!hasSlices) {
    state.kindFilter = "ALL";
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  const defs = [
    ["ALL", "全部类型"],
    ["model", "3D 模型"],
    ["slice", "切片 .gcode.3mf"],
  ];
  defs.forEach(([k, label]) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "chip-btn" + (state.kindFilter === k ? " active" : "");
    btn.textContent = label;
    btn.addEventListener("click", () => {
      state.kindFilter = k;
      renderKindChips();
      renderProjectsTree();
    });
    wrap.appendChild(btn);
  });
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (!s) return "—";
  const h = Math.floor(s / 3600);
  const m = Math.round((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function renderProjectsTree() {
  const container = $("projectsTree");
  container.textContent = "";
  const q = state.searchQuery.trim().toLowerCase();

  const matchesKind = (m) => {
    if (state.kindFilter === "ALL") return true;
    const mk = m.kind || (m.format === "gcode.3mf" ? "slice" : "model");
    return mk === state.kindFilter;
  };

  const filtered = state.projects
    .map((p) => {
      if (state.sectionFilter !== "ALL" && p.section !== state.sectionFilter) return null;
      const projMatchesQ = !q || p.name.toLowerCase().includes(q);
      const visibleModels = p.models.filter(
        (m) => matchesKind(m) && (projMatchesQ || m.name.toLowerCase().includes(q))
      );
      if (!visibleModels.length) return null;
      return { proj: p, visibleModels };
    })
    .filter(Boolean);

  $("projectCountBadge").textContent = String(filtered.length);

  if (!filtered.length) {
    const empty = document.createElement("p");
    empty.className = "note-empty";
    empty.textContent = "未找到匹配的 3D 模型或切片文件（支持 STEP / GLB / STL / .gcode.3mf）";
    container.appendChild(empty);
    return;
  }

  filtered.forEach(({ proj, visibleModels }, idx) => {
    const details = document.createElement("details");
    details.className = "proj-group";
    const isCurrentProj = state.currentProject?.id === proj.id;
    details.open = isCurrentProj || (idx === 0 && !state.currentProject) || Boolean(q) || state.kindFilter === "slice";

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
    mb.textContent = String(visibleModels.length);
    metaRow.appendChild(mb);
    summary.appendChild(metaRow);
    details.appendChild(summary);

    const ul = document.createElement("ul");
    ul.className = "model-list";

    visibleModels.forEach((m) => {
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
      const isSlice = m.kind === "slice" || m.format === "gcode.3mf";
      const fmt = document.createElement("span");
      fmt.className = `fmt-tag ${isSlice ? "slice" : m.format}`;
      fmt.textContent = isSlice ? "切片" : m.format;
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

    if (part.readOnly) {
      const span = document.createElement("span");
      span.className = "part-name-btn";
      span.style.cursor = "default";
      span.textContent = `🧩 ${part.name}`;
      li.appendChild(span);
      ul.appendChild(li);
      return;
    }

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

function setSliceUiVisible(visible) {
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
    badges.appendChild(s);
    return s;
  };

  const a = activePlate.audit || {};
  if (a.has_floating_risk && Array.isArray(a.floating_issues) && a.floating_issues.length) {
    const first = a.floating_issues[0];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "audit-pill danger";
    btn.style.cursor = "pointer";
    btn.title = "点击跳转至悬空起始层并聚焦问题位置";
    btn.textContent = `🚨 悬空必炒面风险 (${a.floating_issues.length}处 · 第${first.layer}层) 定位`;
    btn.addEventListener("click", () => {
      syncLayerReadout(first.layer);
      if (Array.isArray(first.pos_mm) && first.pos_mm.length === 3) {
        viewer.focusNote({ id: null, pin: { pos: first.pos_mm } });
      }
      showToast(`已定位至第 ${first.layer} 层 (Z=${first.z_mm} mm)：${first.label || first.kind}`);
    });
    badges.appendChild(btn);
  } else {
    addPill("✅ 无悬空风险", "ok");
  }

  if (a.has_support) {
    addPill(`⚠️ 含支撑 ${a.support_extrusion_m}m`, "warn");
  } else {
    addPill("✅ 0 支撑", "ok");
  }

  if (a.has_brim) {
    addPill(`🚨 含粘附片 Brim (${a.brim_extrusion_m}m)`, "danger");
  } else {
    addPill("✅ 0 Brim", "ok");
  }

  if (a.is_outside) {
    addPill("🚨 模型越界!", "danger");
  }

  if (a.ams_load_ok === false) {
    addPill("🚨 缺 AMS 上料!", "danger");
  }

  if (activePlate.prediction_sec > 0) {
    addPill(`⏱ ${formatDuration(activePlate.prediction_sec)}`);
  }
  if (activePlate.weight_g > 0) {
    addPill(`⚖️ ${activePlate.weight_g} g`);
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
      dot.style.background = f.color || "#888";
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
    btn.className = "feat-chip" + (isOn ? "" : " off");
    btn.dataset.featId = String(f.id);

    const sw = document.createElement("span");
    sw.className = "feat-swatch";
    sw.style.background = f.color;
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

async function selectSlicePlate(plateIdx) {
  const info = state.currentSliceInfo;
  const model = state.currentModel;
  if (!info || !model) return;
  const pl = (info.plates || []).find((p) => p.index === plateIdx) || info.plates?.[0];
  if (!pl) return;

  state.currentSlicePlateIdx = pl.index;
  renderSliceAuditBar(info, pl);

  $("stageLoading").hidden = false;
  $("stageLoadingText").textContent = `正在渲染第 ${pl.index} 盘 3D 刀路（${pl.layer_count} 层）…`;
  try {
    const tpUrl = `/api/slice-toolpath/${encodeRelPath(model.rel)}?plate=${pl.index}`;
    const res = await viewer.loadSliceToolpath(tpUrl, pl, info.feature_palette);
    state.currentBoundsMm = res.cadBounds;

    const slider = $("sliceLayerSlider");
    slider.min = "1";
    slider.max = String(Math.max(1, res.numLayers));
    slider.value = String(Math.max(1, res.numLayers));
    syncLayerReadout(res.numLayers);

    document.querySelectorAll("[data-slice-focus]").forEach((b) => {
      b.classList.toggle("active", b.dataset.sliceFocus === "all");
    });
    renderSliceFeatureChips(pl);
    viewer.setSavedNotes(state.notes);
    comments.render(state.notes, currentContextMeta());
  } catch (err) {
    showToast(`刀路加载失败：${err.message}`);
  } finally {
    $("stageLoading").hidden = true;
  }
}

async function openModel(proj, model) {
  state.currentProject = proj;
  state.currentModel = model;
  state.currentBoundsMm = null;
  state.currentSliceInfo = null;
  state.draftPin = null;
  comments.setDraftPin(null);

  const isSlice = model.kind === "slice" || model.format === "gcode.3mf";
  setSliceUiVisible(isSlice);

  // Sync URL query for shareable LAN deep links (?file=...)
  const nextUrl = new URL(window.location.href);
  nextUrl.searchParams.set("file", model.rel);
  window.history.replaceState(null, "", nextUrl);

  $("stageProjectCrumb").textContent = proj.name;
  $("stageModelTitle").textContent = model.name;
  $("stageBoundsBadge").hidden = true;
  $("stageEmpty").hidden = true;
  $("stageLoading").hidden = false;
  $("stageLoadingText").textContent = isSlice
    ? `正在解析切片 ${model.name}（提取多盘信息、支撑/Brim 审计与 3D 刀路）…`
    : model.format === "step" || model.format === "stp" || model.format === "xbf"
      ? `正在转换并加载 ${model.name}（首次打开 STEP 需约 0.5–2 秒，后续秒开）…`
      : `正在加载 ${model.name}…`;

  const dlBtn = $("downloadModelBtn");
  dlBtn.hidden = false;
  dlBtn.href = `/api/raw/${encodeRelPath(model.rel)}?download=1`;

  renderProjectsTree();
  renderPreviewsGallery(proj);

  try {
    if (isSlice) {
      const [sliceInfo, notesData] = await Promise.all([
        apiJson(`/api/slice-info/${encodeRelPath(model.rel)}`),
        apiJson(`/api/notes?file=${encodeURIComponent(model.rel)}`),
      ]);
      state.currentSliceInfo = sliceInfo;
      state.notes = notesData.notes || [];
      const firstPlate = sliceInfo.plates?.[0]?.index || 1;
      await selectSlicePlate(firstPlate);
    } else {
      const viewUrl = `/api/model-view/${encodeRelPath(model.rel)}`;
      const [loadResult, notesData] = await Promise.all([
        viewer.loadModel(viewUrl, model.format),
        apiJson(`/api/notes?file=${encodeURIComponent(model.rel)}`),
      ]);

      state.currentBoundsMm = loadResult.cadBounds;
      state.notes = notesData.notes || [];
      viewer.setSavedNotes(state.notes);
      comments.render(state.notes, currentContextMeta());
    }
  } catch (err) {
    showToast(`加载失败：${err.message}`);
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
  renderKindChips();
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

  // Slicer layer scrubber, focus filters, and plate thumbnail modal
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
        if (mode === "support" && !pl.audit?.has_support) showToast("✅ 本盘未检测到任何支撑路径");
        else if (mode === "brim" && !pl.audit?.has_brim) showToast("✅ 本盘未检测到任何 Brim 粘附片路径");
        else if (mode === "overhang" && !pl.audit?.has_overhang) showToast("✅ 本盘未检测到悬垂/桥接路径");
        renderSliceFeatureChips(pl);
      }
    });
  });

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
