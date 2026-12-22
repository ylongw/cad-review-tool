"""Fast cached 3D CAD project scanner supporting both structured (Active/Archive/Downloads) and flat layouts."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import threading
import time

from .converter import IMAGE_EXTS, MODEL_EXTS, is_sliced_3mf
from .notes import SKETCH_DIR_NAME, CadNoteStore

BLOCKED_DIR_NAMES = {
    ".git",
    ".svn",
    ".hg",
    ".cad_cache",
    ".proxy_cache",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    "tmp",
    ".DS_Store",
}

SECTION_DIRS = ("Active", "Archive", "Downloads")
SECTION_ORDER = {"Active": 0, "Workspace": 1, "Archive": 2, "Downloads": 3}

# Prioritize STEP > GLB > Sliced .gcode.3mf > XBF > STL > raw 3MF
FORMAT_PRIORITY = {"step": 0, "stp": 0, "glb": 1, "gcode.3mf": 2, "xbf": 3, "stl": 4, "3mf": 5}


def _rel_posix(root: Path, p: Path) -> str:
    return p.relative_to(root).as_posix()


def _format_size(n: int) -> str:
    if n >= (1 << 20):
        return f"{n / (1 << 20):.1f} MB"
    if n >= 1024:
        return f"{n / 1024:.0f} KB"
    return f"{n} B"


class ProjectScanner:
    """Scans 3D/CAD project directories with TTL caching, ETag generation, and instant invalidation."""

    def __init__(self, projects_root: Path, note_store: CadNoteStore, *, ttl_s: float = 5.0):
        self.projects_root = projects_root
        self.note_store = note_store
        self.ttl_s = ttl_s
        self._lock = threading.Lock()
        self._cached_at: float = 0.0
        self._cached_payload: dict | None = None
        self._cached_etag: str = ""

    def invalidate(self) -> None:
        with self._lock:
            self._cached_at = 0.0

    def get_snapshot(self, *, force: bool = False) -> tuple[dict, str]:
        now = time.monotonic()
        with self._lock:
            if not force and self._cached_payload is not None and (now - self._cached_at) < self.ttl_s:
                return self._cached_payload, self._cached_etag

        payload = self._scan_all()
        raw_hash = hashlib.sha256(
            json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
        ).hexdigest()[:16]
        etag = f'"{raw_hash}"'

        with self._lock:
            self._cached_payload = payload
            self._cached_etag = etag
            self._cached_at = time.monotonic()
            return payload, etag

    def _discover_project_roots(self) -> list[tuple[str, Path]]:
        """Return `(section_name, project_dir)` pairs.
        Handles both `Projects/{Active,Archive,Downloads}/<project>` and generic `<root>/<project>`.
        """
        root = self.projects_root
        if not root.is_dir():
            return []

        found: list[tuple[str, Path]] = []
        has_structured = any((root / s).is_dir() for s in SECTION_DIRS)

        if has_structured:
            for sec in SECTION_DIRS:
                sec_dir = root / sec
                if not sec_dir.is_dir():
                    continue
                for child in sorted(sec_dir.iterdir(), key=lambda p: p.name.lower()):
                    if child.name.startswith(".") or child.name in BLOCKED_DIR_NAMES:
                        continue
                    if child.is_symlink() or not child.is_dir():
                        continue
                    found.append((sec, child))
            return found

        # Generic flat layout: treat top-level subdirectories as projects; also check root itself for loose models
        loose_models = [
            f for f in root.iterdir()
            if f.is_file() and (f.suffix.lower() in MODEL_EXTS or is_sliced_3mf(f))
        ]
        if loose_models:
            found.append(("Workspace", root))
        for child in sorted(root.iterdir(), key=lambda p: p.name.lower()):
            if child.name.startswith(".") or child.name in BLOCKED_DIR_NAMES:
                continue
            if child.is_symlink() or not child.is_dir():
                continue
            found.append(("Workspace", child))
        return found

    def _scan_project(self, section: str, proj_dir: Path) -> dict | None:
        models: list[dict] = []
        previews: list[dict] = []
        note_counts_cache: dict[Path, dict[str, tuple[int, int]]] = {}
        latest_mtime = 0.0
        total_notes = 0

        is_root_bucket = proj_dir == self.projects_root

        for dirpath, dirnames, filenames in os.walk(proj_dir, followlinks=False):
            cur = Path(dirpath)
            # Prune hidden, blocked, and third-party print/fea noise folders (keep references if user opens Downloads)
            if is_root_bucket and cur != proj_dir:
                dirnames[:] = []
                continue
            dirnames[:] = sorted(
                d for d in dirnames
                if not d.startswith(".")
                and d not in BLOCKED_DIR_NAMES
                and d != SKETCH_DIR_NAME
                and (section == "Downloads" or d != "references")
            )

            rel_sub = "" if cur == proj_dir else cur.relative_to(proj_dir).as_posix()
            in_previews = rel_sub == "previews" or rel_sub.startswith("previews/")

            for fn in sorted(filenames):
                if fn.startswith(".") or fn == "cad_review_notes.json":
                    continue
                fp = cur / fn
                ext = fp.suffix.lower()
                sliced = is_sliced_3mf(fp)
                if ext in MODEL_EXTS or sliced:
                    try:
                        st = fp.stat()
                    except OSError:
                        continue
                    if cur not in note_counts_cache:
                        note_counts_cache[cur] = self.note_store.counts_in_dir(cur)
                    nc, unresolved = note_counts_cache[cur].get(fn, (0, 0))
                    total_notes += nc
                    if st.st_mtime > latest_mtime:
                        latest_mtime = st.st_mtime
                    fmt = "gcode.3mf" if sliced else ext.lstrip(".")
                    models.append(
                        {
                            "name": fn,
                            "rel": _rel_posix(self.projects_root, fp),
                            "folder": rel_sub or ".",
                            "format": fmt,
                            "kind": "slice" if sliced else "model",
                            "size_bytes": st.st_size,
                            "size_label": _format_size(st.st_size),
                            "mtime": int(st.st_mtime),
                            "note_count": nc,
                            "open_note_count": unresolved,
                            "priority": FORMAT_PRIORITY.get(fmt, 9),
                        }
                    )
                elif in_previews and ext in IMAGE_EXTS:
                    try:
                        st = fp.stat()
                    except OSError:
                        continue
                    previews.append(
                        {
                            "name": fn,
                            "rel": _rel_posix(self.projects_root, fp),
                            "size_label": _format_size(st.st_size),
                            "mtime": int(st.st_mtime),
                        }
                    )

        if not models:
            return None

        # Sort models: newest STEP/GLB first within project
        models.sort(key=lambda m: (m["priority"], -m["mtime"], m["name"].lower()))
        previews.sort(key=lambda p: p["name"].lower())

        slice_count = sum(1 for m in models if m.get("kind") == "slice")
        proj_id = proj_dir.name if not is_root_bucket else "(root)"
        return {
            "id": f"{section}/{proj_id}" if section != "Workspace" else proj_id,
            "name": proj_id,
            "section": section,
            "model_count": len(models),
            "slice_count": slice_count,
            "note_count": total_notes,
            "open_note_count": sum(m["open_note_count"] for m in models),
            "latest_mtime": int(latest_mtime),
            "models": models,
            "previews": previews,
        }

    def _scan_all(self) -> dict:
        projects: list[dict] = []
        for section, pdir in self._discover_project_roots():
            proj = self._scan_project(section, pdir)
            if proj is not None:
                projects.append(proj)

        # Sort: Active first, then most recently modified project first
        projects.sort(key=lambda p: (SECTION_ORDER.get(p["section"], 9), -p["latest_mtime"], p["name"].lower()))

        total_models = sum(p["model_count"] for p in projects)
        total_slices = sum(p.get("slice_count", 0) for p in projects)
        total_notes = sum(p["note_count"] for p in projects)
        return {
            "root_name": self.projects_root.name,
            "project_count": len(projects),
            "model_count": total_models,
            "slice_count": total_slices,
            "note_count": total_notes,
            "projects": projects,
        }
