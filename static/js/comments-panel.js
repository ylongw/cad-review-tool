/** Annotation composer, inspector and structured export. */
import { $, copyText, formatCoord3D, formatPinForAI, formatSketchForAI, formatSketchSummaryShort, showToast } from "./api.js";
import { action, element, icon } from "./icons.js";
import { describeSketchTools } from "./sketch-pad.js";

const DEFAULT_TAGS = ["尺寸修改", "干涉间隙", "结构加强", "装配手感", "外观细节", "测距参考", "其他"];

function isSketchNote(n) {
  return Boolean(n.kind === "sketch" || n.sketch?.file);
}

function submitOnShortcut(event) {
  if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
}

export class CommentsPanel {
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.kindFilter = "all";
    this.notes = [];
    this.activeNoteId = null;
    this.contextMeta = null;
    this.draftPin = null;
    this.editor = null;
    this.setValidTags(DEFAULT_TAGS);
    this.setComposerMode("pin");
    this._bindEvents();
    this.render([], null);
  }

  setValidTags(tags) {
    if (!Array.isArray(tags) || !tags.length) return;
    this.tags = tags;
    $("tagSelector").replaceChildren(...tags.map((tag) => new Option(tag, tag)));
  }

  setComposerMode(mode) {
    this.composerMode = mode;
    const sketch = mode === "sketch";
    $("draftSketchBanner").hidden = !sketch;
    $("draftPinBanner").hidden = sketch || !this.draftPin;
    $("noteInput").placeholder = sketch ? "草图说明（可选）" : "批注内容…";
    $("saveNoteBtn").textContent = sketch ? "保存草图" : "保存";
  }

  setDraftSketchStatus(analysis) {
    const sk = analysis?.sketchMeta;
    $("draftSketchTitle").textContent = sk ? `${sk.stroke_count} 笔 · ${describeSketchTools(sk.tools)}` : "笔绘";
    $("draftSketchMeta").textContent = sk ? formatSketchSummaryShort(sk) || "" : "";
    if (sk?.stroke_count) this.openComposer();
  }

  openComposer() {
    $("noteForm").hidden = false;
    $("newNoteBtn").setAttribute("aria-expanded", "true");
    this.callbacks.onCompose();
  }

  clearInput() {
    $("noteInput").value = "";
    if ($("tagSelector").value === "测距参考") $("tagSelector").selectedIndex = 0;
    $("noteForm").hidden = true;
    $("newNoteBtn").setAttribute("aria-expanded", "false");
  }

  _bindEvents() {
    $("newNoteBtn").addEventListener("click", () => {
      this.openComposer();
      $("noteInput").focus();
    });
    $("cancelNoteBtn").addEventListener("click", () => {
      this.callbacks.onCancel();
      this.clearInput();
      $("newNoteBtn").focus();
    });
    $("clearDraftPinBtn").addEventListener("click", () => this.callbacks.onClearDraftPin());
    $("clearDraftSketchBtn").addEventListener("click", () => this.callbacks.onClearDraftSketch());
    $("noteInput").addEventListener("keydown", submitOnShortcut);
    $("noteForm").addEventListener("submit", async (event) => {
      event.preventDefault();
      if ($("saveNoteBtn").disabled) return;
      const text = this.getInputText();
      const tag = this.getSelectedTag();
      const sketch = this.composerMode === "sketch";
      if (!sketch && !text) {
        showToast("请输入批注内容");
        $("noteInput").focus();
        return;
      }
      $("saveNoteBtn").disabled = true;
      try {
        if (sketch) await this.callbacks.onSubmitSketch({ text, tag });
        else await this.callbacks.onSubmitNote({ text, tag });
      } finally {
        $("saveNoteBtn").disabled = false;
      }
    });
    document.querySelectorAll("[data-note-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.kindFilter = btn.dataset.noteFilter;
        this.render(this.notes, this.contextMeta);
      });
    });
    $("statusFilter").addEventListener("change", () => this.render(this.notes, this.contextMeta));
    $("copyOpenNotesBtn").addEventListener("click", () => this.copyAllForAI());
  }

  setDraftPin(pin) {
    this.draftPin = pin;
    $("draftPinBanner").hidden = !pin || this.composerMode === "sketch";
    if (!pin) return;
    this.openComposer();
    const m = pin.measure;
    $("draftPinCoords").textContent = m ? `间距 ${m.dist.toFixed(2)} mm` : formatCoord3D(pin.pos);
    $("draftPinPart").textContent = m
      ? `P1 ${formatCoord3D(m.p1)} → P2 ${formatCoord3D(m.p2)} · Δ ${formatCoord3D(m.delta)}`
      : pin.part || "模型表面";
    if (m) $("tagSelector").value = "测距参考";
  }

  getInputText() {
    return $("noteInput").value.trim();
  }

  getSelectedTag() {
    return $("tagSelector").value;
  }

  setActiveNote(noteId, { scrollIntoView = false } = {}) {
    this.activeNoteId = noteId;
    if (scrollIntoView && ![...$("notesList").children].some((li) => li.dataset.noteId === noteId)) {
      const note = this.notes.find((n) => n.id === noteId);
      if (note?.resolved) $("statusFilter").value = "all";
      this.kindFilter = "all";
      this.render(this.notes, this.contextMeta);
    }
    document.querySelectorAll(".note-card").forEach((el) => {
      const hit = el.dataset.noteId === noteId;
      el.classList.toggle("active-note", hit);
      if (hit && scrollIntoView) el.scrollIntoView({ block: "nearest" });
    });
  }

  _edit(note) {
    const form = element("form", "note-editor");
    const input = document.createElement("textarea");
    input.setAttribute("aria-label", "编辑批注正文");
    input.value = note.text;
    input.maxLength = 2000;
    input.required = true;
    input.addEventListener("keydown", submitOnShortcut);
    const select = document.createElement("select");
    select.setAttribute("aria-label", "编辑标签");
    select.append(...this.tags.map((tag) => new Option(tag, tag)));
    select.value = this.tags.includes(note.tag) ? note.tag : "其他";
    const actions = element("div", "composer-actions");
    const cancel = element("button", "", "取消");
    cancel.type = "button";
    cancel.addEventListener("click", () => {
      this.editor = null;
      this.render(this.notes, this.contextMeta);
    });
    const save = element("button", "primary", "保存");
    actions.append(select, cancel, save);
    form.append(input, actions);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (save.disabled) return;
      if (!input.value.trim()) return showToast("请输入批注内容");
      save.disabled = true;
      const saved = await this.callbacks.onEdit(note, { text: input.value.trim(), tag: select.value });
      save.disabled = false;
      if (saved && this.editor?.form === form) {
        this.editor = null;
        this.render(this.notes, this.contextMeta);
        showToast("批注已更新");
      }
    });
    this.editor = { id: note.id, form };
    this.render(this.notes, this.contextMeta);
    input.focus();
  }

  render(notes, contextMeta) {
    const loaded = Boolean(contextMeta?.rel);
    if (contextMeta?.rel !== this.contextMeta?.rel) {
      this.editor = null;
      this.activeNoteId = null;
    }
    this.contextMeta = contextMeta;
    this.notes = notes;
    const open = notes.filter((n) => !n.resolved).length;
    $("newNoteBtn").disabled = !loaded;
    $("notesBadge").textContent = notes.length;
    $("topbarNotesBadge").textContent = open;
    $("topbarNotesBadge").hidden = !open;
    $("openCount").textContent = String(open);
    $("copyOpenNotesBtn").disabled = !open;
    $("copyOpenNotesBtn").title = `复制 ${open} 条未解决批注给 AI`;
    document.querySelectorAll("[data-note-filter]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(this.kindFilter === btn.dataset.noteFilter));
    });
    const ol = $("notesList");
    const scroll = ol.scrollTop;
    ol.replaceChildren();
    notes.forEach((note, index) => {
      if ($("statusFilter").value === "open" && note.resolved) return;
      if (this.kindFilter !== "all" && this.kindFilter !== (isSketchNote(note) ? "sketch" : "pin")) return;
      ol.append(this._card(note, index));
    });
    if (!ol.children.length) {
      const empty = element("li", "note-empty");
      empty.append(icon("note"), element("strong", "", notes.length ? "无匹配批注" : "暂无批注"));
      ol.append(empty);
    }
    ol.scrollTop = scroll;
  }

  _card(note, index) {
    const sketch = isSketchNote(note);
    const measure = note.pin?.measure;
    const kind = sketch ? "sketch" : measure ? "measure" : "pin";
    const li = element("li", "note-card kind-" + kind);
    li.classList.toggle("active-note", this.activeNoteId === note.id);
    li.classList.toggle("resolved-note", Boolean(note.resolved));
    li.dataset.noteId = note.id;
    if (note.created_at) li.title = [note.created_at, note.device].filter(Boolean).join(" · ");

    const header = element("div", "note-card-head");
    const status = action(
      note.resolved ? "check" : "circle",
      note.resolved ? "重新打开" : "标记已解决",
      () => this.callbacks.onToggleResolved(note)
    );
    status.className = "note-status";
    const number = element("span", "note-number", "#" + (index + 1));
    const actions = element("div", "note-actions");
    const remove = action("trash", "删除", () => {
      if (window.confirm(`删除批注 #${index + 1}？`)) this.callbacks.onDeleteNote(note.id);
    });
    remove.classList.add("danger");
    actions.append(
      action("pen", "编辑", () => this._edit(note)),
      action("copy", "复制给 AI", () => this.copySingleForAI(note, index)),
      remove
    );
    header.append(status, number, element("span", "note-tag", note.tag || "其他"), actions);
    li.append(header);

    if (this.editor?.id === note.id) li.append(this.editor.form);
    else li.append(element("p", "note-text", note.text));

    if (sketch && note.sketch?.image_url) {
      const thumb = action("fit", "查看草图大图", () => this.callbacks.onOpenSketchLightbox(note, index));
      thumb.className = "note-sketch-thumb-btn";
      const image = new Image();
      image.loading = "lazy";
      image.src = note.sketch.image_url;
      image.alt = `草图 #${index + 1}`;
      thumb.prepend(image);
      li.append(thumb);
      const geo = formatSketchSummaryShort(note.sketch);
      if (geo) li.append(element("p", "note-sketch-geo", geo));
    }

    const hasJump = Boolean(note.pin?.pos || note.pin?.camera || sketch);
    const hasPart = Boolean(note.pin?.part);
    if (hasJump || hasPart) {
      const meta = element("div", "note-meta-line");
      if (hasJump) {
        const shortCoord = Array.isArray(note.pin?.pos)
          ? note.pin.pos.map((v) => Number(v).toFixed(1)).join(", ")
          : "";
        const label = measure ? `${measure.dist.toFixed(2)} mm` : shortCoord || "视角";
        const jump = action(
          "target",
          sketch ? "飞回视角并叠加草图" : "飞回视角",
          () => this.callbacks.onJumpNote(note, index),
          label
        );
        jump.className = "note-coord-btn";
        if (note.pin?.pos) jump.title = formatCoord3D(note.pin.pos);
        meta.append(jump);
      }
      if (hasPart) {
        const leaf = note.pin.part.split("/").pop() || note.pin.part;
        const part = element("span", "note-part-line", leaf);
        part.title = note.pin.part;
        meta.append(part);
      }
      li.append(meta);
    }
    return li;
  }

  _buildHeaderLine(hasSketch) {
    const meta = this.contextMeta || {};
    const boundsStr = Array.isArray(meta.boundsMm)
      ? ` · 包络 ${meta.boundsMm[0]}×${meta.boundsMm[1]}×${meta.boundsMm[2]} mm`
      : "";
    const sketchTip = hasSketch ? "，含笔绘草图请先用 read_file 查看对应本地 PNG" : "";
    return `3D 模型审阅反馈（${meta.projectId || "project"} / ${meta.rel || meta.fileName || ""}${boundsStr}${sketchTip}）：\n`;
  }

  formatSingleLineForAI(n, idx) {
    const isSk = isSketchNote(n);
    const kindTag = isSk ? "[笔绘草图]" : "[标点]";
    const tagStr = n.tag ? `[${n.tag}] ` : " ";
    const geoStr = isSk
      ? formatSketchForAI(n)
      : n.pin
        ? formatPinForAI(n.pin)
        : "";
    const geoPart = geoStr ? `${geoStr}：` : "";
    const statusStr = n.resolved ? "（已处理）" : "";
    return `${idx + 1}. ${kindTag}${tagStr}${geoPart}${n.text}${statusStr}`;
  }

  copySingleForAI(note, idx) {
    const isSk = isSketchNote(note);
    const out = this._buildHeaderLine(isSk) + this.formatSingleLineForAI(note, idx);
    copyText(
      out,
      isSk
        ? `已复制笔绘草图 #${idx + 1}（含 PNG 本地路径与 3D 区域坐标）`
        : `已复制文本批注 #${idx + 1}（含 3D 坐标）`
    );
  }

  copyAllForAI() {
    const list = this.notes.filter((note) => !note.resolved);
    if (!list.length) return;
    const body = list.map((note) => this.formatSingleLineForAI(note, this.notes.indexOf(note))).join("\n");
    copyText(this._buildHeaderLine(list.some(isSketchNote)) + body, `已复制 ${list.length} 条未解决批注`);
  }
}
