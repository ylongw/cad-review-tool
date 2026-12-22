"""Read only the matching cad_gate report and project review fields."""

from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path

from .converter import MODEL_EXTS, is_sliced_3mf
from .scanner import SECTION_DIRS

MAX_REPORT_BYTES = 4 << 20


def _number(value):
    if type(value) in (int, float) and math.isfinite(value):
        return value
    return None


def _size(values):
    if isinstance(values, list) and len(values) == 3 and all(_number(v) is not None for v in values):
        return values
    return None


def _message(value):
    if isinstance(value, dict):
        value = value.get("message") or value.get("summary") or value.get("title") or value.get("code")
    return value.strip()[:1500] if isinstance(value, str) else ""


def _checks(data):
    checks = []
    for step in data.get("checks", []):
        if not isinstance(step, dict) or step.get("operation") not in ("dfm", "interference"):
            continue
        findings = []
        for item in step.get("findings") or []:
            if isinstance(item, dict) and item.get("severity") == "info":
                continue
            findings.append(_message(item) or "检查发现异常")
        checks.append({
            "operation": step["operation"],
            "id": _message(step.get("id")),
            "summary": _message(step.get("summary")),
            "findings": findings,
            "incomplete": bool(step.get("exit") or step.get("partial") or step.get("skipped")
                               or step.get("unmeasured") or step.get("overlaps")),
        })
    return checks


def _matches_export(project: Path, model: Path, hashes: dict) -> bool | None:
    expected = hashes.get(model.relative_to(project).as_posix())
    if not expected:
        # A homonymous model in another version directory is a different export.
        if any(Path(name).name == model.name for name in hashes):
            return False
        return None
    digest = hashlib.sha256()
    with model.open("rb") as source:
        for block in iter(lambda: source.read(512 * 1024), b""):
            digest.update(block)
    return digest.hexdigest() == expected


def read_report(root: Path, model: Path) -> dict | None:
    """Both paths are resolved by the HTTP layer. Never accept a report path from the client."""
    if model.suffix.lower() not in MODEL_EXTS or is_sliced_3mf(model):
        return None
    try:
        folders = model.parent.relative_to(root).parts
        if any((root / section).is_dir() for section in SECTION_DIRS):
            if len(folders) < 2 or folders[0] not in SECTION_DIRS:
                return None
            project = root.joinpath(*folders[:2])
        else:
            project = root / folders[0] if folders else root
        path = project / "reports" / f"{model.stem}.cad.json"
        if path.resolve() != path or not path.is_file() or path.stat().st_size > MAX_REPORT_BYTES:
            return None
        with path.open("rb") as source:
            raw = source.read(MAX_REPORT_BYTES + 1)
        if len(raw) > MAX_REPORT_BYTES:
            return None
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict) or type(data.get("ok")) is not bool:
            return None
        doc = data.get("documents", {}).get(data.get("id"), {})
        meshes = []
        for name, mesh in data.get("mesh_readback", {}).items():
            meshes.append({
                "name": Path(name).name,
                "watertight": mesh.get("watertight") if type(mesh.get("watertight")) is bool else None,
                "size_mm": _size(mesh.get("size_mm")),
                **{key: _number(mesh.get(key)) for key in (
                    "triangles", "boundary_edges", "non_manifold_edges", "volume_mm3"
                )},
            })
        result = {
            "name": path.name,
            "ok": data["ok"],
            "matches_export": _matches_export(project, model, data.get("sha256", {})),
            "size_mm": _size(doc.get("bounds", {}).get("size")),
            "volume_mm3": _number(doc.get("volume")),
            "support_mm3": _number(doc.get("support_mm3")),
            "checks": _checks(data),
            "meshes": meshes,
            "warnings": [_message(item) for item in data.get("warnings", [])],
            "error": _message(data.get("error")),
        }
        return result
    except (OSError, ValueError, TypeError, AttributeError, OverflowError, RecursionError, RuntimeError):
        return None
