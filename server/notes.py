"""Thread-safe persistent multi-file 3D CAD review notes, 3D coordinate pins & Apple Pencil sketch store."""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import threading
from typing import Callable
from urllib.parse import quote
import uuid

VALID_TAGS = (
    "尺寸修改",
    "干涉间隙",
    "结构加强",
    "装配手感",
    "外观细节",
    "测距参考",
    "其他",
)

VALID_KINDS = ("pin", "sketch")
VALID_SKETCH_TOOLS = ("pen", "arrow", "circle", "rect")
SKETCH_DIR_NAME = "cad_review_sketches"
SKETCH_FILENAME_RE = re.compile(r"^sketch_[a-f0-9]{6,24}\.png$")
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
MAX_SKETCH_PNG_BYTES = 6 << 20  # 6 MiB decoded PNG cap


def _clean_vec3(raw, *, ndigits: int = 2) -> list[float] | None:
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        return None
    out: list[float] = []
    for v in raw:
        try:
            f = float(v)
        except (TypeError, ValueError):
            return None
        if not math.isfinite(f):
            return None
        out.append(round(f, ndigits))
    return out


def _clean_int(raw, *, lo: int = 0, hi: int = 100000, default: int = 0) -> int:
    try:
        v = int(raw)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, v))


def sanitize_kind(raw_kind: str | None) -> str:
    k = str(raw_kind or "").strip().lower()
    return k if k in VALID_KINDS else "pin"


def decode_sketch_png(raw_data_url: str | None) -> bytes:
    """Strictly validate and decode a base64 PNG data URL."""
    if not isinstance(raw_data_url, str) or not raw_data_url.strip():
        raise ValueError("Sketch PNG image data is required")
    s = raw_data_url.strip()
    prefix = "data:image/png;base64,"
    if s.startswith(prefix):
        b64_part = s[len(prefix):]
    else:
        raise ValueError("Sketch image must be a data:image/png;base64 URL")
    # Quick pre-check before base64 decode (~1.37x expansion)
    if len(b64_part) > (MAX_SKETCH_PNG_BYTES * 4 // 3) + 1024:
        raise ValueError("Sketch PNG exceeds 6 MB size limit")
    try:
        raw = base64.b64decode(b64_part, validate=True)
    except Exception as exc:
        raise ValueError("Invalid base64 PNG payload") from exc
    if len(raw) > MAX_SKETCH_PNG_BYTES:
        raise ValueError("Sketch PNG exceeds 6 MB size limit")
    if not raw.startswith(PNG_MAGIC):
        raise ValueError("Uploaded sketch bytes are not a valid PNG")
    return raw


def sanitize_sketch_meta(raw_sketch) -> dict | None:
    """Validate compact 3D geometric metadata extracted from a 2D Pencil sketch overlay."""
    if not isinstance(raw_sketch, dict):
        return None

    out: dict = {
        "width": _clean_int(raw_sketch.get("width"), lo=1, hi=8192, default=0),
        "height": _clean_int(raw_sketch.get("height"), lo=1, hi=8192, default=0),
        "stroke_count": _clean_int(raw_sketch.get("stroke_count"), lo=0, hi=10000, default=0),
        "hit_count": _clean_int(raw_sketch.get("hit_count"), lo=0, hi=100000, default=0),
    }

    raw_tools = raw_sketch.get("tools")
    if isinstance(raw_tools, list):
        tools: list[str] = []
        for t in raw_tools:
            ts = str(t or "").strip().lower()
            if ts in VALID_SKETCH_TOOLS and ts not in tools:
                tools.append(ts)
        if tools:
            out["tools"] = tools

    raw_parts = raw_sketch.get("parts")
    if isinstance(raw_parts, list):
        parts: list[str] = []
        for p in raw_parts:
            ps = str(p or "").strip()[:1024]
            if ps and ps not in parts:
                parts.append(ps)
            if len(parts) >= 16:
                break
        if parts:
            out["parts"] = parts

    raw_bbox = raw_sketch.get("bbox_mm")
    if isinstance(raw_bbox, dict):
        bmin = _clean_vec3(raw_bbox.get("min"), ndigits=2)
        bmax = _clean_vec3(raw_bbox.get("max"), ndigits=2)
        if bmin is not None and bmax is not None:
            lo = [min(bmin[i], bmax[i]) for i in range(3)]
            hi = [max(bmin[i], bmax[i]) for i in range(3)]
            size = [round(hi[i] - lo[i], 2) for i in range(3)]
            center = [round((lo[i] + hi[i]) * 0.5, 2) for i in range(3)]
            out["bbox_mm"] = {"min": lo, "max": hi, "size": size, "center": center}

    norm = _clean_vec3(raw_sketch.get("dominant_normal"), ndigits=3)
    if norm is not None:
        out["dominant_normal"] = norm

    raw_arrows = raw_sketch.get("arrows")
    if isinstance(raw_arrows, list):
        arrows: list[dict] = []
        for item in raw_arrows[:12]:
            if not isinstance(item, dict):
                continue
            p_from = _clean_vec3(item.get("from"), ndigits=2)
            p_to = _clean_vec3(item.get("to"), ndigits=2)
            if p_from is None or p_to is None:
                continue
            dx = round(p_to[0] - p_from[0], 2)
            dy = round(p_to[1] - p_from[1], 2)
            dz = round(p_to[2] - p_from[2], 2)
            dist = round(math.sqrt(dx * dx + dy * dy + dz * dz), 2)
            if dist > 1e-6:
                vec_dir = [round(dx / dist, 3), round(dy / dist, 3), round(dz / dist, 3)]
            else:
                vec_dir = _clean_vec3(item.get("dir"), ndigits=3) or [0.0, 0.0, 0.0]
            arrows.append(
                {
                    "from": p_from,
                    "to": p_to,
                    "delta": [dx, dy, dz],
                    "dir": vec_dir,
                    "dist_mm": dist,
                    "to_on_surface": bool(item.get("to_on_surface", False)),
                }
            )
        if arrows:
            out["arrows"] = arrows

    return out


def sanitize_pin_3d(raw_pin) -> dict | None:
    """Validate and normalize a 3D surface pin (CAD mm coordinates, normal, part name, camera pose, ruler)."""
    if not isinstance(raw_pin, dict):
        return None
    pos = _clean_vec3(raw_pin.get("pos"), ndigits=2)
    cam = raw_pin.get("camera")
    clean_cam = None
    if isinstance(cam, dict):
        c_pos = _clean_vec3(cam.get("pos"), ndigits=2)
        c_tgt = _clean_vec3(cam.get("target"), ndigits=2)
        if c_pos is not None and c_tgt is not None:
            clean_cam = {"pos": c_pos, "target": c_tgt}
            if cam.get("projection") == "orthographic":
                height = cam.get("height")
                if isinstance(height, (float, int)) and 0 < height <= 1e8:
                    clean_cam.update(projection="orthographic", height=round(height, 6))
            sections = {}
            for axis in "XYZ":
                planes = cam.get("sections")
                plane = planes.get(axis) if isinstance(planes, dict) else None
                if isinstance(plane, dict):
                    offset = plane.get("position")
                    if isinstance(offset, (float, int)) and abs(offset) <= 1e8:
                        sections[axis] = {"position": offset, "flip": plane.get("flip") is True}
            if sections:
                clean_cam["sections"] = sections

    # Allow camera-only pin when a sketch had no direct mesh hit, otherwise require valid pos
    if pos is None and clean_cam is None:
        return None

    pin: dict = {}
    if pos is not None:
        pin["pos"] = pos
    normal = _clean_vec3(raw_pin.get("normal"), ndigits=3)
    if normal is not None:
        pin["normal"] = normal

    part = str(raw_pin.get("part") or "").strip()[:1024]
    if part:
        pin["part"] = part

    if clean_cam is not None:
        pin["camera"] = clean_cam

    meas = raw_pin.get("measure")
    if isinstance(meas, dict):
        p1 = _clean_vec3(meas.get("p1"), ndigits=2)
        p2 = _clean_vec3(meas.get("p2"), ndigits=2)
        if p1 is not None and p2 is not None:
            dx = round(p2[0] - p1[0], 2)
            dy = round(p2[1] - p1[1], 2)
            dz = round(p2[2] - p1[2], 2)
            dist = round(math.sqrt(dx * dx + dy * dy + dz * dz), 2)
            pin["measure"] = {"p1": p1, "p2": p2, "delta": [dx, dy, dz], "dist": dist}

    return pin


def sanitize_tag(raw_tag: str | None) -> str:
    t = str(raw_tag or "").strip()
    return t if t in VALID_TAGS else "其他"


class CadNoteStore:
    """Multi-file safe `cad_review_notes.json` & `cad_review_sketches/` manager alongside each model directory."""

    def __init__(self, *, on_change: Callable[[], None] | None = None):
        self._lock = threading.RLock()
        self.on_change = on_change

    @staticmethod
    def _notes_file(fp: Path) -> Path:
        return fp.parent / "cad_review_notes.json"

    @staticmethod
    def _sketch_dir(fp: Path) -> Path:
        return fp.parent / SKETCH_DIR_NAME

    @classmethod
    def resolve_sketch_path(cls, fp: Path, filename: str) -> Path | None:
        name = Path(str(filename or "")).name
        if not SKETCH_FILENAME_RE.match(name):
            return None
        sdir = cls._sketch_dir(fp).resolve()
        candidate = (sdir / name).resolve()
        if not candidate.is_relative_to(sdir):
            return None
        return candidate

    @classmethod
    def enrich_note_for_api(cls, fp: Path, rel: str, note: dict) -> dict:
        """Return a shallow copy enriched with normalized `kind`, runtime `image_url`, and local `abs_path`."""
        out = dict(note)
        has_sketch = isinstance(out.get("sketch"), dict) and bool(out["sketch"].get("file"))
        out["kind"] = sanitize_kind(out.get("kind")) if "kind" in out else ("sketch" if has_sketch else "pin")
        if has_sketch:
            sk = dict(out["sketch"])
            fname = Path(str(sk["file"])).name
            if SKETCH_FILENAME_RE.match(fname):
                sk["filename"] = fname
                sk["image_url"] = f"/api/sketch-image?file={quote(rel)}&name={quote(fname)}"
                resolved = cls.resolve_sketch_path(fp, fname)
                if resolved is not None:
                    sk["abs_path"] = str(resolved)
            out["sketch"] = sk
        return out

    @classmethod
    def enrich_notes_for_api(cls, fp: Path, rel: str, notes: list[dict]) -> list[dict]:
        return [cls.enrich_note_for_api(fp, rel, n) for n in notes]

    @staticmethod
    def _read_store(nf: Path) -> dict[str, list[dict]]:
        if not nf.is_file():
            return {}
        try:
            data = json.loads(nf.read_text(encoding="utf-8"))
        except Exception:
            return {}
        if isinstance(data, dict) and isinstance(data.get("files"), dict):
            return {str(k): list(v) for k, v in data["files"].items() if isinstance(v, list)}
        return {}

    def load(self, fp: Path) -> list[dict]:
        nf = self._notes_file(fp)
        store = self._read_store(nf)
        return list(store.get(fp.name, []))

    def counts_in_dir(self, directory: Path) -> dict[str, tuple[int, int]]:
        """Total and unresolved counts from the same snapshot."""
        store = self._read_store(directory / "cad_review_notes.json")
        return {
            name: (len(notes), sum(1 for n in notes if isinstance(n, dict) and not n.get("resolved")))
            for name, notes in store.items() if notes
        }

    def count_in_dir(self, directory: Path) -> dict[str, int]:
        return {k: total for k, (total, _) in self.counts_in_dir(directory).items()}

    def save(self, fp: Path, notes: list[dict]) -> list[dict]:
        ordered = list(notes)
        nf = self._notes_file(fp)
        with self._lock:
            store = self._read_store(nf)
            store[fp.name] = ordered
            clean_files = {k: v for k, v in store.items() if v}
            if clean_files:
                payload = {
                    "schema_version": 1,
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                    "files": clean_files,
                }
                tmp = nf.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                tmp.replace(nf)
            elif nf.is_file():
                nf.unlink(missing_ok=True)
        if self.on_change:
            self.on_change()
        return ordered

    def create(
        self,
        fp: Path,
        *,
        text: str,
        tag: str = "其他",
        device: str = "",
        raw_pin=None,
        kind: str = "pin",
        raw_sketch=None,
        sketch_image_data: str | None = None,
    ) -> tuple[dict, list[dict]]:
        clean_kind = sanitize_kind(kind)
        note_id = uuid.uuid4().hex[:10]
        clean_text = (text or "").strip()[:2000]

        sketch_meta: dict | None = None
        if clean_kind == "sketch":
            png_bytes = decode_sketch_png(sketch_image_data)
            sdir = self._sketch_dir(fp)
            sdir.mkdir(parents=True, exist_ok=True)
            fname = f"sketch_{note_id}.png"
            target_png = sdir / fname
            tmp_png = sdir / f".{fname}.tmp"
            tmp_png.write_bytes(png_bytes)
            tmp_png.replace(target_png)

            sketch_meta = sanitize_sketch_meta(raw_sketch) or {}
            sketch_meta["file"] = f"{SKETCH_DIR_NAME}/{fname}"
            sketch_meta["size_bytes"] = len(png_bytes)
            if not clean_text:
                clean_text = "见笔绘草图批注"

        pin = sanitize_pin_3d(raw_pin)
        note: dict = {
            "id": note_id,
            "kind": clean_kind,
            "text": clean_text,
            "tag": sanitize_tag(tag),
            "device": device.strip()[:40],
            "resolved": False,
            "created_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
        }
        if pin is not None:
            note["pin"] = pin
        if sketch_meta is not None:
            note["sketch"] = sketch_meta

        with self._lock:
            notes = self.load(fp)
            notes.append(note)
            saved = self.save(fp, notes)
            return note, saved

    def update(
        self,
        fp: Path,
        note_id: str,
        *,
        text: str | None = None,
        tag: str | None = None,
        resolved: bool | None = None,
        pin_present: bool = False,
        raw_pin=None,
    ) -> tuple[dict | None, list[dict]]:
        with self._lock:
            notes = self.load(fp)
            target = next((n for n in notes if n.get("id") == note_id), None)
            if not target:
                return None, notes
            if text is not None:
                if not isinstance(text, str) or not 1 <= len(text.strip()) <= 2000:
                    raise ValueError("批注正文需为 1 至 2000 个字符")
                target["text"] = text.strip()
            if tag is not None:
                if not isinstance(tag, str) or tag.strip() not in VALID_TAGS:
                    raise ValueError("请选择有效的批注标签")
                target["tag"] = tag.strip()
            if resolved is not None:
                target["resolved"] = bool(resolved)
            if pin_present:
                if raw_pin is None:
                    target.pop("pin", None)
                else:
                    pin = sanitize_pin_3d(raw_pin)
                    if pin is not None:
                        target["pin"] = pin
            target["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M")
            saved = self.save(fp, notes)
            return target, saved

    def delete(self, fp: Path, note_id: str) -> list[dict]:
        with self._lock:
            notes = self.load(fp)
            removed = [n for n in notes if n.get("id") == note_id]
            kept = [n for n in notes if n.get("id") != note_id]
            saved = self.save(fp, kept)

            for n in removed:
                sk = n.get("sketch")
                if isinstance(sk, dict) and sk.get("file"):
                    fname = Path(str(sk["file"])).name
                    img_fp = self.resolve_sketch_path(fp, fname)
                    if img_fp is not None and img_fp.is_file():
                        img_fp.unlink(missing_ok=True)
            # Clean up empty sketch directory if nothing remains
            sdir = self._sketch_dir(fp)
            if sdir.is_dir():
                try:
                    if not any(sdir.iterdir()):
                        sdir.rmdir()
                except OSError:
                    pass
            return saved
