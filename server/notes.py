"""Thread-safe persistent multi-file 3D CAD review notes & 3D coordinate pin annotation store."""
from __future__ import annotations

from datetime import datetime, timezone
import json
import math
from pathlib import Path
import threading
from typing import Callable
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


def sanitize_pin_3d(raw_pin) -> dict | None:
    """Validate and normalize a 3D surface pin (CAD mm coordinates, normal, part name, camera pose, ruler)."""
    if not isinstance(raw_pin, dict):
        return None
    pos = _clean_vec3(raw_pin.get("pos"), ndigits=2)
    if pos is None:
        return None

    pin: dict = {"pos": pos}
    normal = _clean_vec3(raw_pin.get("normal"), ndigits=3)
    if normal is not None:
        pin["normal"] = normal

    part = str(raw_pin.get("part") or "").strip()[:120]
    if part:
        pin["part"] = part

    cam = raw_pin.get("camera")
    if isinstance(cam, dict):
        c_pos = _clean_vec3(cam.get("pos"), ndigits=2)
        c_tgt = _clean_vec3(cam.get("target"), ndigits=2)
        if c_pos is not None and c_tgt is not None:
            pin["camera"] = {"pos": c_pos, "target": c_tgt}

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
    """Multi-file safe `cad_review_notes.json` manager stored cleanly alongside each model directory."""

    def __init__(self, *, on_change: Callable[[], None] | None = None):
        self._lock = threading.Lock()
        self.on_change = on_change

    @staticmethod
    def _notes_file(fp: Path) -> Path:
        return fp.parent / "cad_review_notes.json"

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

    def count_in_dir(self, directory: Path) -> dict[str, int]:
        nf = directory / "cad_review_notes.json"
        store = self._read_store(nf)
        return {k: len(v) for k, v in store.items() if v}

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
    ) -> tuple[dict, list[dict]]:
        pin = sanitize_pin_3d(raw_pin)
        note: dict = {
            "id": uuid.uuid4().hex[:10],
            "text": text.strip()[:2000],
            "tag": sanitize_tag(tag),
            "device": device.strip()[:40],
            "resolved": False,
            "created_at": datetime.now().strftime("%Y-%m-%d %H:%M"),
        }
        if pin is not None:
            note["pin"] = pin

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
        notes = self.load(fp)
        target = next((n for n in notes if n.get("id") == note_id), None)
        if not target:
            return None, notes
        if text is not None:
            target["text"] = text.strip()[:2000]
        if tag is not None:
            target["tag"] = sanitize_tag(tag)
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
        notes = [n for n in self.load(fp) if n.get("id") != note_id]
        return self.save(fp, notes)
