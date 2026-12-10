/** Right-rail 3D Pin Comments Panel + Structured AI Feedback Markdown Exporter. */

import { $, copyText, formatCoord3D, formatPinForAI, showToast } from "./api.js";

const DEFAULT_TAGS = ["尺寸修改", "干涉间隙", "结构加强", "装配手感", "外观细节", "测距参考", "其他"];

export class CommentsPanel {
  constructor({ onJumpNote, onSubmitNote, onToggleResolved, onDeleteNote, onPickPinMode, onClearDraftPin }) {
    this.onJumpNote = onJumpNote;
    this.onSubmitNote = onSubmitNote;
    this.onToggleResolved = onToggleResolved;
    this.onDeleteNote = onDeleteNote;
    this.onPickPinMode = onPickPinMode;
    this.onClearDraftPin = onClearDraftPin;

    this.tags = [...DEFAULT_TAGS];
    this.selectedTag = "尺寸修改";
    this.notes = [];
    this.activeNoteId = null;
    this.contextMeta = null;

    this._renderTags();
    this._bindEvents();
  }

  setValidTags(tags) {
    if (Array.isArray(tags) && tags.length) {
      this.tags = tags;
      if (!this.tags.includes(this.selectedTag)) this.selectedTag = this.tags[0];
      this._renderTags();
    }
  }

  _renderTags() {
    const wrap = $("tagSelector");
    wrap.textContent = "";
    this.tags.forEach((tag) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tag-pill" + (tag === this.selectedTag ? " active" : "");
      btn.textContent = tag;
      btn.addEventListener("click", () => {
        this.selectedTag = tag;
        this._renderTags();
      });
      wrap.appendChild(btn);
    });
  }

  selectTag(tag) {
    if (this.tags.includes(tag)) {
      this.selectedTag = tag;
      this._renderTags();
    }
  }

  _bindEvents() {
    $("quickPickPinBtn").addEventListener("click", () => this.onPickPinMode?.());
    $("clearDraftPinBtn").addEventListener("click", () => this.onClearDraftPin?.());

    $("noteInput").addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        $("noteForm").requestSubmit();
      }
    });

    $("noteForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const text = $("noteInput").value.trim();
      if (!text) {
        showToast("请输入批注内容后再保存");
        $("noteInput").focus();
        return;
      }
      this.onSubmitNote?.({ text, tag: this.selectedTag });
    });

    $("copyOpenNotesBtn").addEventListener("click", () => this.copyAllForAI());
  }

  setDraftPin(pin) {
    const banner = $("draftPinBanner");
    if (!pin || !Array.isArray(pin.pos)) {
      banner.hidden = true;
      return;
    }
    banner.hidden = false;
    if (pin.measure) {
      $("draftPinCoords").textContent = `📏 间距 ${pin.measure.dist.toFixed(2)} mm · 中点 ${formatCoord3D(pin.pos)}`;
      $("draftPinPart").textContent = `P1${formatCoord3D(pin.measure.p1)} → P2${formatCoord3D(pin.measure.p2)}`;
      this.selectTag("测距参考");
    } else {
      $("draftPinCoords").textContent = `📍 @ ${formatCoord3D(pin.pos)}`;
      $("draftPinPart").textContent = pin.part ? `零件：${pin.part}` : "模型表面选点";
    }
  }

  clearInput() {
    $("noteInput").value = "";
  }

  focusInput() {
    $("noteInput").focus({ preventScroll: true });
  }

  setActiveNote(noteId, { scrollIntoView = false } = {}) {
    this.activeNoteId = noteId;
    document.querySelectorAll(".note-card").forEach((el) => {
      const hit = el.dataset.noteId === noteId;
      el.classList.toggle("active-note", hit);
      if (hit && scrollIntoView) el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  render(notes, contextMeta) {
    this.notes = notes || [];
    this.contextMeta = contextMeta || null;
    const count = String(this.notes.length);
    $("notesBadge").textContent = count;
    $("topbarNotesBadge").textContent = count;

    const ol = $("notesList");
    ol.textContent = "";

    if (!this.notes.length) {
      const li = document.createElement("li");
      li.className = "note-empty";
      li.textContent = "当前模型还没有 3D 批注。\n点击顶部「📍 3D 标记」，在模型任意表面轻点即可记录精确三维坐标并添加批注。";
      ol.appendChild(li);
      return;
    }

    this.notes.forEach((n, idx) => {
      const li = document.createElement("li");
      li.className =
        "note-card" +
        (this.activeNoteId === n.id ? " active-note" : "") +
        (n.resolved ? " resolved-note" : "");
      li.dataset.noteId = n.id;

      const head = document.createElement("div");
      head.className = "note-card-head";

      const badges = document.createElement("div");
      badges.className = "note-card-badges";

      const num = document.createElement("span");
      num.className = "pin-num-pill" + (n.pin ? "" : " no-pin");
      num.textContent = `#${idx + 1}`;
      badges.appendChild(num);

      if (n.tag) {
        const tagEl = document.createElement("span");
        tagEl.className = "note-tag-badge";
        tagEl.textContent = n.tag;
        badges.appendChild(tagEl);
      }

      if (n.pin && Array.isArray(n.pin.pos)) {
        const coordBtn = document.createElement("button");
        coordBtn.type = "button";
        coordBtn.className = "note-coord-btn";
        coordBtn.textContent = n.pin.measure
          ? `📏 ${Number(n.pin.measure.dist).toFixed(2)} mm`
          : formatCoord3D(n.pin.pos);
        coordBtn.title = "定位相机到此 3D 标记点";
        coordBtn.addEventListener("click", () => this.onJumpNote?.(n, idx));
        badges.appendChild(coordBtn);
      }

      head.appendChild(badges);
      li.appendChild(head);

      if (n.pin?.part) {
        const partLine = document.createElement("div");
        partLine.className = "note-part-line";
        partLine.textContent = `零件: ${n.pin.part}`;
        li.appendChild(partLine);
      }

      const textP = document.createElement("p");
      textP.className = "note-text";
      textP.textContent = n.text;
      li.appendChild(textP);

      const foot = document.createElement("div");
      foot.className = "note-foot";

      const meta = document.createElement("span");
      meta.textContent = `${n.created_at || ""}${n.device ? ` · ${n.device}` : ""}`;
      foot.appendChild(meta);

      const actions = document.createElement("div");
      actions.className = "note-actions";

      const copyOne = document.createElement("button");
      copyOne.type = "button";
      copyOne.className = "text-action-btn";
      copyOne.textContent = "复制";
      copyOne.addEventListener("click", () => this.copySingleForAI(n, idx));
      actions.appendChild(copyOne);

      const resBtn = document.createElement("button");
      resBtn.type = "button";
      resBtn.className = "text-action-btn";
      resBtn.textContent = n.resolved ? "重开" : "已处理";
      resBtn.addEventListener("click", () => this.onToggleResolved?.(n));
      actions.appendChild(resBtn);

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "text-action-btn danger";
      delBtn.textContent = "删除";
      delBtn.addEventListener("click", () => this.onDeleteNote?.(n.id));
      actions.appendChild(delBtn);

      foot.appendChild(actions);
      li.appendChild(foot);
      ol.appendChild(li);
    });
  }

  _buildHeaderLine() {
    const meta = this.contextMeta || {};
    const boundsStr = Array.isArray(meta.boundsMm)
      ? ` · 包络 ${meta.boundsMm[0]}×${meta.boundsMm[1]}×${meta.boundsMm[2]} mm`
      : "";
    return `3D 模型审阅反馈（${meta.projectId || "project"} / ${meta.rel || meta.fileName || ""}${boundsStr}）：\n`;
  }

  _formatSingleLine(n, idx) {
    const tagStr = n.tag ? `[${n.tag}] ` : "";
    const pinStr = n.pin ? `${formatPinForAI(n.pin)}：` : "";
    const statusStr = n.resolved ? "（已处理）" : "";
    return `${idx + 1}. ${tagStr}${pinStr}${n.text}${statusStr}`;
  }

  copySingleForAI(note, idx) {
    const out = this._buildHeaderLine() + this._formatSingleLine(note, idx);
    copyText(out, `已复制批注 #${idx + 1}（含 3D 坐标）`);
  }

  copyAllForAI() {
    if (!this.notes.length) {
      showToast("当前模型还没有批注");
      return;
    }
    const activeNotes = this.notes.filter((n) => !n.resolved);
    const list = activeNotes.length ? activeNotes : this.notes;
    const body = list.map((n, i) => this._formatSingleLine(n, i)).join("\n");
    const noteKind = activeNotes.length && activeNotes.length < this.notes.length ? "未处理批注" : "全部批注";
    copyText(this._buildHeaderLine() + body, `已复制 ${list.length} 条${noteKind}（含 3D 毫米坐标），可直接粘贴给 AI`);
  }
}
