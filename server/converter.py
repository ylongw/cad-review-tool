"""On-demand STEP/XBF/3MF -> GLB converter with mtime disk cache, plus fast binary/ASCII STL & GLB metadata probing."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import struct
import subprocess
import threading

MODEL_EXTS = {".step", ".stp", ".glb", ".stl", ".xbf", ".3mf"}
DIRECT_VIEW_EXTS = {".glb", ".stl"}
CONVERTIBLE_EXTS = {".step", ".stp", ".xbf", ".3mf"}
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}

_CAD_DOC_TYPE = {
    ".step": "step",
    ".stp": "step",
    ".xbf": "xbf",
    ".3mf": "threemf",
}


def is_sliced_3mf(fp: Path) -> bool:
    """Exclude Bambu/Orca sliced G-code bundles (*.gcode.3mf) from raw CAD geometry lists."""
    return fp.name.lower().endswith(".gcode.3mf")


def probe_stl_meta(fp: Path) -> dict:
    """Fast pure-Python STL triangle count & bounding box probe."""
    try:
        size = fp.stat().st_size
        if size < 84:
            return {"format": "stl", "size_bytes": size}
        with fp.open("rb") as f:
            header = f.read(80)
            n_tri = struct.unpack("<I", f.read(4))[0]
            expected_bin = 84 + n_tri * 50
            if expected_bin == size and n_tri > 0:
                # Binary STL: sample or scan fast using struct.iter_unpack
                if n_tri <= 250_000:
                    data = f.read(n_tri * 50)
                    xmin = ymin = zmin = math.inf
                    xmax = ymax = zmax = -math.inf
                    for rec in struct.iter_unpack("<12fH", data):
                        for k in (3, 6, 9):
                            x, y, z = rec[k], rec[k + 1], rec[k + 2]
                            if x < xmin:
                                xmin = x
                            if x > xmax:
                                xmax = x
                            if y < ymin:
                                ymin = y
                            if y > ymax:
                                ymax = y
                            if z < zmin:
                                zmin = z
                            if z > zmax:
                                zmax = z
                    return {
                        "format": "stl",
                        "triangles": n_tri,
                        "bounds_mm": [round(xmax - xmin, 2), round(ymax - ymin, 2), round(zmax - zmin, 2)],
                        "min_mm": [round(xmin, 2), round(ymin, 2), round(zmin, 2)],
                        "max_mm": [round(xmax, 2), round(ymax, 2), round(zmax, 2)],
                        "size_bytes": size,
                    }
                return {"format": "stl", "triangles": n_tri, "size_bytes": size}
        return {"format": "stl", "size_bytes": size}
    except Exception:
        return {"format": "stl"}


def probe_glb_meta(fp: Path) -> dict:
    """Fast pure-Python GLB JSON chunk header probe (extracts mesh names & generator)."""
    try:
        size = fp.stat().st_size
        with fp.open("rb") as f:
            hdr = f.read(12)
            if len(hdr) < 12:
                return {"format": "glb", "size_bytes": size}
            magic, _ver, _total = struct.unpack("<3I", hdr)
            if magic != 0x46546C67:  # 'glTF'
                return {"format": "glb", "size_bytes": size}
            chunk_hdr = f.read(8)
            chunk_len, chunk_type = struct.unpack("<2I", chunk_hdr)
            if chunk_type != 0x4E4F534A or chunk_len > (16 << 20):
                return {"format": "glb", "size_bytes": size}
            gltf = json.loads(f.read(chunk_len).decode("utf-8"))
        nodes = gltf.get("nodes") or []
        parts = [str(n.get("name") or f"part_{i}") for i, n in enumerate(nodes) if n.get("mesh") is not None]
        gen = str((gltf.get("asset") or {}).get("generator") or "")
        return {
            "format": "glb",
            "generator": gen,
            "part_count": len(parts),
            "parts": parts[:200],
            "size_bytes": size,
        }
    except Exception:
        return {"format": "glb"}


class ModelConverter:
    """Thread-safe on-demand STEP/XBF/3MF -> GLB converter with persistent mtime cache."""

    def __init__(self, cache_dir: Path, cad_bin: str = ""):
        self.cache_dir = cache_dir
        self.cad_bin = cad_bin
        self._locks_guard = threading.Lock()
        self._file_locks: dict[str, threading.Lock] = {}

    @property
    def available(self) -> bool:
        return bool(self.cad_bin and Path(self.cad_bin).is_file())

    def _lock_for(self, key: str) -> threading.Lock:
        with self._locks_guard:
            lk = self._file_locks.get(key)
            if lk is None:
                lk = threading.Lock()
                self._file_locks[key] = lk
            return lk

    def _cache_path(self, src: Path) -> Path:
        st = src.stat()
        sig = f"{src.resolve()}|{st.st_size}|{st.st_mtime_ns}"
        digest = hashlib.sha256(sig.encode("utf-8")).hexdigest()[:16]
        safe_stem = "".join(ch if ch.isalnum() or ch in ("-", "_") else "_" for ch in src.stem)[:48]
        return self.cache_dir / f"{safe_stem}_{digest}.glb"

    def resolve_viewable(self, src: Path) -> tuple[Path, str, bool]:
        """Return `(view_file_path, format_str, was_converted)`.
        Raises ValueError / RuntimeError if format unsupported or conversion fails.
        """
        ext = src.suffix.lower()
        if ext in DIRECT_VIEW_EXTS:
            return src, ext.lstrip("."), False
        if ext not in CONVERTIBLE_EXTS or is_sliced_3mf(src):
            raise ValueError(f"Unsupported 3D model format: {src.name}")
        if not self.available:
            raise RuntimeError(
                "STEP/XBF/3MF viewing requires the `cad` (text-to-cad) CLI. "
                "Install it or export GLB/STL files directly."
            )

        dst = self._cache_path(src)
        lk = self._lock_for(str(dst))
        with lk:
            if dst.is_file() and dst.stat().st_size > 64:
                return dst, "glb", True

            self.cache_dir.mkdir(parents=True, exist_ok=True)
            tmp_dst = dst.with_suffix(".tmp.glb")
            if tmp_dst.exists():
                tmp_dst.unlink(missing_ok=True)

            doc_type = _CAD_DOC_TYPE[ext]
            cmd = [self.cad_bin, doc_type, "export", str(src), str(tmp_dst)]
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=120,
            )
            if proc.returncode != 0 or not tmp_dst.is_file() or tmp_dst.stat().st_size <= 64:
                tmp_dst.unlink(missing_ok=True)
                err_tail = (proc.stderr or proc.stdout or "conversion failed").strip().splitlines()[-3:]
                raise RuntimeError("cad export failed: " + " | ".join(err_tail))

            tmp_dst.replace(dst)
            return dst, "glb", True

    def probe_meta(self, src: Path) -> dict:
        ext = src.suffix.lower()
        st = src.stat()
        base = {
            "source_format": ext.lstrip("."),
            "size_bytes": st.st_size,
            "convertible": ext in CONVERTIBLE_EXTS and self.available,
            "direct_view": ext in DIRECT_VIEW_EXTS,
        }
        if ext == ".stl":
            base.update(probe_stl_meta(src))
        elif ext == ".glb":
            base.update(probe_glb_meta(src))
        elif ext in CONVERTIBLE_EXTS and self.available:
            cached = self._cache_path(src)
            if cached.is_file():
                base.update(probe_glb_meta(cached))
                base["cached_glb"] = True
            else:
                base["cached_glb"] = False
        return base
