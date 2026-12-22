"""Bambu Studio / OrcaSlicer / PrusaSlicer `.gcode.3mf` inspector, red-line auditor & 3D toolpath cache.

Zero external dependencies (Python 3.10+ stdlib only):
- Extracts multi-plate metadata, print time, filament weights/colors, and built-in plate preview PNGs.
- Audits each plate for Support paths, Brim/Skirt paths, bed-bounds overflow, and AMS filament load sequences.
- Parses G0/G1/G2/G3 toolpaths (including XY arc tessellation) with `; FEATURE:` / `; TYPE:` tags into a compact
  binary `.gbin` format cached by source file mtime for instant WebGL LineSegments rendering on desktop & iPad.
"""
from __future__ import annotations

from collections import deque
import hashlib
import json
import math
import os
from pathlib import Path
import re
import struct
import tempfile
import threading
import xml.etree.ElementTree as ET
import zipfile

PARSER_VERSION = 3
MAX_PREVIEW_SEGMENTS = 280_000

# Canonical feature categories (indices match frontend color/filter palette)
FEATURE_DEFS = [
    {"id": 0, "key": "outer_wall", "label": "外壁", "color": "#f97316"},
    {"id": 1, "key": "inner_wall", "label": "内壁", "color": "#38bdf8"},
    {"id": 2, "key": "overhang", "label": "悬垂/桥接", "color": "#06b6d4"},
    {"id": 3, "key": "surface", "label": "顶底面", "color": "#a78bfa"},
    {"id": 4, "key": "infill", "label": "内部填充", "color": "#ef4444"},
    {"id": 5, "key": "support", "label": "支撑", "color": "#22c55e"},
    {"id": 6, "key": "brim", "label": "Brim/Skirt", "color": "#ec4899"},
    {"id": 7, "key": "prime_tower", "label": "擦料塔", "color": "#eab308"},
    {"id": 8, "key": "other", "label": "其他", "color": "#94a3b8"},
]

# Feature IDs that should NEVER be decimated during downsampling
CRITICAL_FEATURE_IDS = {0, 2, 5, 6}

_PLATE_GCODE_RE = re.compile(r"^Metadata/plate_(\d+)\.gcode$")
_TOKEN_RE = re.compile(r"([XYZEFGIJxyzefgij])([-+]?(?:\d+\.?\d*|\.\d+))")


def classify_feature(raw_name: str) -> tuple[int, str]:
    """Map Bambu Studio `; FEATURE:` or Prusa/Orca `; TYPE:` label to (category_id, sub_tag)."""
    s = raw_name.strip().lower()
    if not s:
        return 8, "other"
    if "support" in s:
        return 5, "support"
    if "brim" in s:
        return 6, "brim"
    if "skirt" in s:
        return 6, "skirt"
    if "overhang" in s:
        return 2, "overhang_wall"
    if "bridge" in s or "floating" in s:
        return 2, "overhang"
    if "outer wall" in s or "external perimeter" in s:
        return 0, "outer_wall"
    if "inner wall" in s or "perimeter" in s:
        return 1, "inner_wall"
    if "top surface" in s or "bottom surface" in s or "internal solid" in s or "ironing" in s:
        return 3, "surface"
    if "infill" in s:
        return 4, "infill"
    if "prime tower" in s or "wipe tower" in s:
        return 7, "prime_tower"
    return 8, "other"


def _parse_bed_size(settings: dict) -> list[float]:
    area = settings.get("printable_area")
    if isinstance(area, list) and area:
        xs, ys = [], []
        for item in area:
            if isinstance(item, str) and "x" in item:
                parts = item.split("x", 1)
                try:
                    xs.append(float(parts[0]))
                    ys.append(float(parts[1]))
                except ValueError:
                    pass
        if xs and ys:
            w = max(xs) - min(xs)
            h = max(ys) - min(ys)
            if w > 50 and h > 50:
                return [round(w, 1), round(h, 1)]
    return [256.0, 256.0]


def _parse_slice_info_xml(raw_xml: bytes) -> dict[int, dict]:
    plates: dict[int, dict] = {}
    try:
        root = ET.fromstring(raw_xml)
    except Exception:
        return plates

    for plate_el in root.findall("plate"):
        meta: dict[str, str] = {}
        for m in plate_el.findall("metadata"):
            k = m.attrib.get("key")
            if k:
                meta[k] = m.attrib.get("value", "")
        try:
            idx = int(meta.get("index", "1"))
        except ValueError:
            idx = len(plates) + 1

        objects = []
        for obj_el in plate_el.findall("object"):
            name = obj_el.attrib.get("name", "").strip()
            if name and obj_el.attrib.get("skipped", "false").lower() != "true":
                objects.append(name)

        filaments = []
        for fil_el in plate_el.findall("filament"):
            a = fil_el.attrib
            try:
                used_g = float(a.get("used_g", "0") or 0)
            except ValueError:
                used_g = 0.0
            try:
                used_m = float(a.get("used_m", "0") or 0)
            except ValueError:
                used_m = 0.0
            try:
                load_t = float(a.get("total_load_time", "0") or 0)
            except ValueError:
                load_t = 0.0
            filaments.append(
                {
                    "id": a.get("id", ""),
                    "type": a.get("type", ""),
                    "color": a.get("color", "#888888"),
                    "used_g": round(used_g, 2),
                    "used_m": round(used_m, 2),
                    "used_for_support": a.get("used_for_support", "false").lower() == "true",
                    "total_load_time": round(load_t, 2),
                }
            )

        try:
            pred_sec = int(float(meta.get("prediction", "0") or 0))
        except ValueError:
            pred_sec = 0
        try:
            weight_g = round(float(meta.get("weight", "0") or 0), 2)
        except ValueError:
            weight_g = 0.0

        plates[idx] = {
            "index": idx,
            "prediction_sec": pred_sec,
            "weight_g": weight_g,
            "outside": meta.get("outside", "false").lower() == "true",
            "support_used_xml": meta.get("support_used", "false").lower() == "true",
            "nozzle_diameter": meta.get("nozzle_diameters", ""),
            "objects": objects,
            "filaments": filaments,
        }
    return plates


def _detect_floating_issues(
    compact_layers: list[tuple[float, list[tuple]]],
    *,
    support_used: bool,
    overhang_wall_e_mm: float,
    overhang_wall_by_layer: dict[int, float],
) -> list[dict]:
    """Layer-by-layer 1 mm grid occupancy audit catching floating islands, mid-air cantilevers,
    and severe unsupported overhang walls (Red Line #16).
    """
    # Feature IDs considered actual model geometry vs non-model helpers (Support=5, Brim=6, Prime=7, Other=8)
    non_model_ids = {5, 6, 7, 8}
    layers_all: list[set[tuple[int, int]]] = []
    layers_model: list[set[tuple[int, int]]] = []
    layers_z: list[float] = []

    for lz, lsegs in compact_layers:
        s_all: set[tuple[int, int]] = set()
        s_mod: set[tuple[int, int]] = set()
        for x1, y1, x2, y2, _zv, fid, _fil in lsegs:
            is_mod = fid not in non_model_ids
            dist = math.hypot(x2 - x1, y2 - y1)
            steps = max(1, int(math.ceil(dist / 0.65)))
            for s in range(steps + 1):
                t = s / steps
                cell = (int(x1 + (x2 - x1) * t), int(y1 + (y2 - y1) * t))
                s_all.add(cell)
                if is_mod:
                    s_mod.add(cell)
        layers_all.append(s_all)
        layers_model.append(s_mod)
        layers_z.append(lz)

    issues: list[dict] = []
    obj_start_i = 0
    for i in range(1, len(layers_model)):
        if layers_z[i] <= 0.36 or (layers_z[i - 1] > 0.0 and layers_z[i] < layers_z[i - 1] - 0.05):
            obj_start_i = i
            continue
        mod = layers_model[i]
        if not mod:
            continue
        prev_base = set(layers_all[i - 1])
        # Account for 1-2 layer top Z-gap air space above Support interface (within same object)
        if i - obj_start_i >= 2:
            prev_base |= layers_all[i - 2] - layers_model[i - 2]
        if i - obj_start_i >= 3:
            prev_base |= layers_all[i - 3] - layers_model[i - 3]

        dilated: set[tuple[int, int]] = set()
        for gx, gy in prev_base:
            for dx in (-1, 0, 1):
                for dy in (-1, 0, 1):
                    dilated.add((gx + dx, gy + dy))

        unsup = mod - dilated
        if not unsup:
            continue

        visited: set[tuple[int, int]] = set()
        for cell in unsup:
            if cell in visited:
                continue
            comp: list[tuple[int, int]] = []
            q: deque[tuple[int, int]] = deque([cell])
            visited.add(cell)
            while q:
                c = q.popleft()
                comp.append(c)
                cx, cy = c
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                    nb = (cx + dx, cy + dy)
                    if nb in unsup and nb not in visited:
                        visited.add(nb)
                        q.append(nb)

            area_mm2 = len(comp)
            if area_mm2 < 6:
                continue

            comp_set = set(comp)
            anchors = []
            for cx, cy in comp:
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nb = (cx + dx, cy + dy)
                    if nb in mod and nb in dilated:
                        anchors.append((cx, cy))
                        break

            cx_m = round(sum(c[0] for c in comp) / area_mm2, 1)
            cy_m = round(sum(c[1] for c in comp) / area_mm2, 1)
            z_mm = round(layers_z[i], 2)

            if not anchors:
                issues.append(
                    {
                        "kind": "FLOATING_ISLAND",
                        "label": "悬空孤岛",
                        "layer": i + 1,
                        "z_mm": z_mm,
                        "area_mm2": area_mm2,
                        "max_reach_mm": 999,
                        "pos_mm": [cx_m, cy_m, z_mm],
                    }
                )
            else:
                dist_map = {a: 1 for a in anchors}
                bq: deque[tuple[int, int]] = deque(anchors)
                max_reach = 1
                while bq:
                    u = bq.popleft()
                    du = dist_map[u]
                    if du > max_reach:
                        max_reach = du
                    ux, uy = u
                    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                        nb = (ux + dx, uy + dy)
                        if nb in comp_set and nb not in dist_map:
                            dist_map[nb] = du + 1
                            bq.append(nb)
                if max_reach >= 5 and area_mm2 >= 20:
                    issues.append(
                        {
                            "kind": "UNSUPPORTED_CANTILEVER",
                            "label": "无支撑悬臂",
                            "layer": i + 1,
                            "z_mm": z_mm,
                            "area_mm2": area_mm2,
                            "max_reach_mm": max_reach,
                            "pos_mm": [cx_m, cy_m, z_mm],
                        }
                    )

    if (not support_used) and overhang_wall_by_layer:
        peak_li, peak_e = max(overhang_wall_by_layer.items(), key=lambda kv: kv[1])
        if overhang_wall_e_mm >= 3.0 or peak_e >= 1.5:
            lz = round(layers_z[peak_li], 2)
            # Estimate centroid of overhang-wall segments on peak layer
            oh_xs, oh_ys = [], []
            for x1, y1, x2, y2, _zv, fid, _fil in compact_layers[peak_li][1]:
                if fid == 2:
                    oh_xs.extend([x1, x2])
                    oh_ys.extend([y1, y2])
            cx_m = round(sum(oh_xs) / len(oh_xs), 1) if oh_xs else 128.0
            cy_m = round(sum(oh_ys) / len(oh_ys), 1) if oh_ys else 128.0
            issues.append(
                {
                    "kind": "SEVERE_OVERHANG_WALL",
                    "label": "严重无支撑悬垂",
                    "layer": peak_li + 1,
                    "z_mm": lz,
                    "area_mm2": 0,
                    "max_reach_mm": 0,
                    "overhang_wall_e_mm": round(overhang_wall_e_mm, 2),
                    "pos_mm": [cx_m, cy_m, lz],
                }
            )

    issues.sort(
        key=lambda x: (
            0 if x["kind"] == "FLOATING_ISLAND" else (1 if x["kind"] == "UNSUPPORTED_CANTILEVER" else 2),
            -x["max_reach_mm"],
            -x["area_mm2"],
        )
    )
    return issues[:12]


def _parse_gcode_plate(
    gcode_text: str,
    *,
    bed_size: list[float],
    plate_meta: dict,
    settings: dict,
) -> tuple[dict, bytes]:
    """Parse one plate's G-code into summary/audit metadata + compact binary CRG1 toolpath."""
    bed_x, bed_y = bed_size[0], bed_size[1]

    abs_xyz = True
    rel_e = True  # Bambu Studio defaults to M83 relative extrusion
    x = 0.0
    y = 0.0
    z = 0.0
    e_pos = 0.0
    cur_feat_id = 8
    cur_sub_tag = "other"
    cur_filament = 0
    layer_idx = -1
    in_body = False  # True once first CHANGE_LAYER / LAYER_CHANGE or non-Custom feature appears

    # Per-layer storage: list of (z_mm, list_of_tuples)
    # tuple = (x1, y1, x2, y2, z, feat_id, fil_id)
    layers_z: list[float] = []
    layers_segs: list[list[tuple]] = []

    feat_ext_mm = [0.0] * len(FEATURE_DEFS)
    feat_seg_cnt = [0] * len(FEATURE_DEFS)
    brim_mm = 0.0
    skirt_mm = 0.0
    overhang_wall_e_mm = 0.0
    overhang_wall_by_layer: dict[int, float] = {}
    has_p2s_start = False
    has_ams_m620 = False

    min_x = min_y = min_z = float("inf")
    max_x = max_y = max_z = float("-inf")
    any_outside = False

    def ensure_layer(z_val: float) -> int:
        nonlocal layer_idx
        if layer_idx < 0:
            layer_idx = 0
            layers_z.append(z_val)
            layers_segs.append([])
        return layer_idx

    def add_seg(x1: float, y1: float, x2: float, y2: float, zv: float, ext_delta: float) -> None:
        nonlocal min_x, min_y, min_z, max_x, max_y, max_z, any_outside, brim_mm, skirt_mm, overhang_wall_e_mm
        if not in_body and cur_feat_id == 8:
            # Skip startup nozzle prime/purge line outside actual model layers
            return
        li = ensure_layer(zv)
        layers_segs[li].append((x1, y1, x2, y2, zv, cur_feat_id, cur_filament))
        feat_ext_mm[cur_feat_id] += ext_delta
        feat_seg_cnt[cur_feat_id] += 1
        if cur_sub_tag == "brim":
            brim_mm += ext_delta
        elif cur_sub_tag == "skirt":
            skirt_mm += ext_delta
        elif cur_sub_tag == "overhang_wall":
            overhang_wall_e_mm += ext_delta
            overhang_wall_by_layer[li] = overhang_wall_by_layer.get(li, 0.0) + ext_delta

        # Track part/support/brim bounds
        if x1 < min_x: min_x = x1
        if x2 < min_x: min_x = x2
        if x1 > max_x: max_x = x1
        if x2 > max_x: max_x = x2
        if y1 < min_y: min_y = y1
        if y2 < min_y: min_y = y2
        if y1 > max_y: max_y = y1
        if y2 > max_y: max_y = y2
        if zv < min_z: min_z = zv
        if zv > max_z: max_z = zv

        if x1 < -1.0 or x2 < -1.0 or y1 < -1.0 or y2 < -1.0 or x1 > bed_x + 1.0 or x2 > bed_x + 1.0 or y1 > bed_y + 1.0 or y2 > bed_y + 1.0:
            any_outside = True

    for raw_line in gcode_text.splitlines():
        line = raw_line.strip()
        if not line:
            continue

        if line[0] == ";":
            if "P2S start gcode" in line:
                has_p2s_start = True
            up = line[1:].lstrip()
            if up.startswith("FEATURE:"):
                cur_feat_id, cur_sub_tag = classify_feature(up[8:])
                if cur_feat_id != 8:
                    in_body = True
            elif up.startswith("TYPE:"):
                cur_feat_id, cur_sub_tag = classify_feature(up[5:])
                if cur_feat_id != 8:
                    in_body = True
            elif up.startswith("CHANGE_LAYER") or up.startswith("LAYER_CHANGE"):
                in_body = True
                layer_idx += 1
                layers_z.append(z)
                layers_segs.append([])
            elif up.startswith("Z_HEIGHT:"):
                try:
                    zh = float(up[9:].strip())
                    z = zh
                    if layer_idx >= 0:
                        layers_z[layer_idx] = zh
                except ValueError:
                    pass
            continue

        # Strip inline comment
        semi = line.find(";")
        if semi != -1:
            line = line[:semi].strip()
            if not line:
                continue

        # Quick prefix dispatch
        c0 = line[0]
        if c0 == "M":
            if line.startswith("M83"):
                rel_e = True
            elif line.startswith("M82"):
                rel_e = False
            elif line.startswith("M620 M") or line.startswith("M620 S"):
                has_ams_m620 = True
            continue

        if c0 == "T":
            rest = line[1:].split(None, 1)[0]
            if rest.isdigit():
                tid = int(rest)
                if 0 <= tid <= 15:
                    cur_filament = tid
            continue

        if c0 != "G":
            continue

        # Parse G-command number
        sp = line.find(" ")
        cmd = line[:sp] if sp != -1 else line
        if cmd == "G90":
            abs_xyz = True
            continue
        if cmd == "G91":
            abs_xyz = False
            continue
        if cmd == "G92":
            for k, v in _TOKEN_RE.findall(line[sp + 1:] if sp != -1 else ""):
                if k in ("E", "e"):
                    e_pos = float(v)
            continue

        if cmd not in ("G0", "G1", "G2", "G3"):
            continue

        nx, ny, nz = x, y, z
        e_val = None
        i_off = 0.0
        j_off = 0.0
        has_xy = False
        has_z = False

        if sp != -1:
            for k, v in _TOKEN_RE.findall(line[sp + 1:]):
                fv = float(v)
                ku = k.upper()
                if ku == "X":
                    nx = fv if abs_xyz else (x + fv)
                    has_xy = True
                elif ku == "Y":
                    ny = fv if abs_xyz else (y + fv)
                    has_xy = True
                elif ku == "Z":
                    nz = fv if abs_xyz else (z + fv)
                    has_z = True
                elif ku == "E":
                    e_val = fv
                elif ku == "I":
                    i_off = fv
                elif ku == "J":
                    j_off = fv

        if has_z and nz != z:
            z = nz
            if layer_idx >= 0 and layers_z[layer_idx] == 0.0:
                layers_z[layer_idx] = z

        ext_delta = 0.0
        if e_val is not None:
            if rel_e:
                ext_delta = e_val
            else:
                ext_delta = e_val - e_pos
                e_pos = e_val

        if ext_delta > 1e-6 and has_xy and (nx != x or ny != y or cmd in ("G2", "G3")):
            if cmd in ("G0", "G1"):
                add_seg(x, y, nx, ny, z, ext_delta)
            else:
                # Tessellate G2 (CW) / G3 (CCW) arc smoothly into ~1.5 mm chords
                cx = x + i_off
                cy = y + j_off
                r = math.hypot(i_off, j_off)
                if r < 1e-4:
                    add_seg(x, y, nx, ny, z, ext_delta)
                else:
                    a0 = math.atan2(y - cy, x - cx)
                    a1 = math.atan2(ny - cy, nx - cx)
                    cw = (cmd == "G2")
                    da = a1 - a0
                    if cw:
                        if da >= 0:
                            da -= 2.0 * math.pi
                    else:
                        if da <= 0:
                            da += 2.0 * math.pi
                    if abs(da) < 1e-6 and math.hypot(nx - x, ny - y) < 1e-3:
                        da = -2.0 * math.pi if cw else 2.0 * math.pi
                    arc_len = abs(da) * r
                    steps = max(2, min(48, int(math.ceil(arc_len / 1.5))))
                    step_ext = ext_delta / steps
                    px, py = x, y
                    for s_i in range(1, steps + 1):
                        if s_i == steps:
                            qx, qy = nx, ny
                        else:
                            ang = a0 + da * (s_i / steps)
                            qx = cx + r * math.cos(ang)
                            qy = cy + r * math.sin(ang)
                        add_seg(px, py, qx, qy, z, step_ext)
                        px, py = qx, qy

        x, y = nx, ny

    # Drop empty trailing/leading layers cleanly
    compact_layers: list[tuple[float, list[tuple]]] = []
    compact_oh_by_layer: dict[int, float] = {}
    for orig_li, (lz, lsegs) in enumerate(zip(layers_z, layers_segs)):
        if lsegs:
            new_li = len(compact_layers)
            compact_layers.append((lz, lsegs))
            if orig_li in overhang_wall_by_layer:
                compact_oh_by_layer[new_li] = overhang_wall_by_layer[orig_li]

    # Physics-based floating island / unsupported cantilever detection (runs BEFORE decimation!)
    has_support_early = bool(plate_meta.get("support_used_xml")) or feat_seg_cnt[5] > 0
    floating_issues = _detect_floating_issues(
        compact_layers,
        support_used=has_support_early,
        overhang_wall_e_mm=overhang_wall_e_mm,
        overhang_wall_by_layer=compact_oh_by_layer,
    )

    # Smart decimation if huge multi-color file exceeds WebGL mobile budget
    # NEVER drops Support (5), Brim/Skirt (6), Overhang/Bridge (2), or Outer Wall (0)!
    total_segs = sum(len(s) for _, s in compact_layers)
    decimated = False
    if total_segs > MAX_PREVIEW_SEGMENTS:
        decimated = True
        min_len_sq = 0.75 * 0.75
        new_layers = []
        for lz, lsegs in compact_layers:
            kept = []
            for seg in lsegs:
                fid = seg[5]
                if fid in CRITICAL_FEATURE_IDS:
                    kept.append(seg)
                    continue
                dx = seg[2] - seg[0]
                dy = seg[3] - seg[1]
                if (dx * dx + dy * dy) >= min_len_sq:
                    kept.append(seg)
            if not kept and lsegs:
                kept.append(lsegs[0])
            new_layers.append((lz, kept))
        compact_layers = new_layers
        total_segs = sum(len(s) for _, s in compact_layers)

        # Second pass stride on non-critical segments if still over budget
        if total_segs > MAX_PREVIEW_SEGMENTS:
            stride = max(2, int(math.ceil(total_segs / MAX_PREVIEW_SEGMENTS)))
            new_layers2 = []
            for lz, lsegs in compact_layers:
                kept = [
                    seg for idx_s, seg in enumerate(lsegs)
                    if seg[5] in CRITICAL_FEATURE_IDS or (idx_s % stride == 0)
                ]
                if not kept and lsegs:
                    kept.append(lsegs[0])
                new_layers2.append((lz, kept))
            compact_layers = new_layers2
            total_segs = sum(len(s) for _, s in compact_layers)

    # Pack binary CRG1 toolpath
    num_layers = len(compact_layers)
    safe_max_z = 0.0 if max_z == float("-inf") else float(max_z)
    out = bytearray()
    out += struct.pack("<4sIIIfffI", b"CRG1", PARSER_VERSION, num_layers, total_segs, float(bed_x), float(bed_y), safe_max_z, 0)

    offset = 0
    for lz, lsegs in compact_layers:
        out += struct.pack("<fII", float(lz), offset, len(lsegs))
        offset += len(lsegs)

    pack_seg = struct.Struct("<fffffBBH").pack
    for li, (_, lsegs) in enumerate(compact_layers):
        li_clamped = min(li, 65535)
        for x1, y1, x2, y2, zv, fid, fil_id in lsegs:
            out += pack_seg(x1, y1, x2, y2, zv, fid & 0xFF, fil_id & 0xFF, li_clamped)

    # Build feature stats & red-line audit
    feature_stats = []
    for fdef in FEATURE_DEFS:
        fid = fdef["id"]
        if feat_seg_cnt[fid] > 0:
            feature_stats.append(
                {
                    **fdef,
                    "segments": feat_seg_cnt[fid],
                    "extrusion_m": round(feat_ext_mm[fid] / 1000.0, 2),
                }
            )

    brim_type_cfg = str(settings.get("brim_type") or "").strip().lower()
    try:
        brim_w_cfg = float(settings.get("brim_width") or 0)
    except (ValueError, TypeError):
        brim_w_cfg = 0.0

    has_support = bool(plate_meta.get("support_used_xml")) or feat_seg_cnt[5] > 0
    has_brim = (brim_mm > 0.0) or (brim_type_cfg not in ("", "no_brim") and brim_w_cfg > 0 and feat_seg_cnt[6] > 0)
    has_skirt = skirt_mm > 0.0
    has_overhang = feat_seg_cnt[2] > 0
    is_outside = bool(plate_meta.get("outside")) or any_outside

    filaments = plate_meta.get("filaments") or []
    total_load_time = sum(float(f.get("total_load_time") or 0) for f in filaments)
    printer_model = str(settings.get("printer_model") or "")
    is_p2s = "p2s" in printer_model.lower() or has_p2s_start
    ams_load_ok = (total_load_time > 0 and (not is_p2s or (has_p2s_start and has_ams_m620))) if filaments else None

    bounds_mm = (
        [round(max_x - min_x, 2), round(max_y - min_y, 2), round(max_z - min_z, 2)]
        if min_x != float("inf")
        else [0.0, 0.0, 0.0]
    )

    plate_summary = {
        **plate_meta,
        "layer_count": num_layers,
        "segment_count": total_segs,
        "decimated": decimated,
        "max_z_mm": round(safe_max_z, 2),
        "bounds_mm": bounds_mm,
        "features": feature_stats,
        "audit": {
            "has_support": has_support,
            "support_extrusion_m": round(feat_ext_mm[5] / 1000.0, 2),
            "has_brim": has_brim,
            "brim_extrusion_m": round(brim_mm / 1000.0, 2),
            "has_skirt": has_skirt,
            "has_overhang": has_overhang,
            "overhang_extrusion_m": round(feat_ext_mm[2] / 1000.0, 2),
            "overhang_wall_e_mm": round(overhang_wall_e_mm, 2),
            "has_floating_risk": len(floating_issues) > 0,
            "floating_issues": floating_issues,
            "is_outside": is_outside,
            "brim_type_cfg": brim_type_cfg or "no_brim",
            "ams_load_ok": ams_load_ok,
            "has_p2s_start": has_p2s_start,
        },
    }
    return plate_summary, bytes(out)


class SliceInspector:
    """Thread-safe `.gcode.3mf` parser and mtime-keyed binary toolpath cache."""

    def __init__(self, cache_dir: Path):
        self.cache_dir = cache_dir / "slices"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self._locks_guard = threading.Lock()
        self._file_locks: dict[str, threading.Lock] = {}

    def _lock_for(self, key: str) -> threading.Lock:
        with self._locks_guard:
            lk = self._file_locks.get(key)
            if lk is None:
                lk = threading.Lock()
                self._file_locks[key] = lk
            return lk

    def _cache_key(self, fp: Path) -> str:
        st = fp.stat()
        raw = f"{fp.resolve()}:{st.st_size}:{st.st_mtime_ns}:v{PARSER_VERSION}".encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:20]

    def _ensure_parsed(self, fp: Path) -> tuple[str, dict]:
        key = self._cache_key(fp)
        meta_fp = self.cache_dir / f"{key}_meta.json"
        if meta_fp.is_file():
            try:
                return key, json.loads(meta_fp.read_text(encoding="utf-8"))
            except Exception:
                pass

        with self._lock_for(key):
            if meta_fp.is_file():
                try:
                    return key, json.loads(meta_fp.read_text(encoding="utf-8"))
                except Exception:
                    pass
            meta = self._parse_archive(fp, key)
            self._atomic_write_bytes(meta_fp, json.dumps(meta, ensure_ascii=False).encode("utf-8"))
            return key, meta

    def _atomic_write_bytes(self, dest: Path, data: bytes) -> None:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=dest.parent, prefix=".slc-")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, dest)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _parse_archive(self, fp: Path, key: str) -> dict:
        if not zipfile.is_zipfile(fp):
            raise ValueError("不是合法的 .gcode.3mf 压缩包")

        with zipfile.ZipFile(fp, "r") as z:
            names = set(z.namelist())

            settings: dict = {}
            if "Metadata/project_settings.config" in names:
                try:
                    settings = json.loads(z.read("Metadata/project_settings.config").decode("utf-8", errors="ignore"))
                except Exception:
                    settings = {}

            xml_plates: dict[int, dict] = {}
            if "Metadata/slice_info.config" in names:
                xml_plates = _parse_slice_info_xml(z.read("Metadata/slice_info.config"))

            gcode_entries: list[tuple[int, str]] = []
            for n in names:
                m = _PLATE_GCODE_RE.match(n)
                if m:
                    gcode_entries.append((int(m.group(1)), n))
            gcode_entries.sort(key=lambda t: t[0])

            if not gcode_entries:
                raise ValueError("该 .3mf 文件中未包含 Metadata/plate_*.gcode 切片刀路")

            bed_size = _parse_bed_size(settings)
            plates_out = []

            for p_idx, gcode_name in gcode_entries:
                base_meta = xml_plates.get(
                    p_idx,
                    {
                        "index": p_idx,
                        "prediction_sec": 0,
                        "weight_g": 0.0,
                        "outside": False,
                        "support_used_xml": False,
                        "nozzle_diameter": str(settings.get("nozzle_diameter", [""])[0] if isinstance(settings.get("nozzle_diameter"), list) else ""),
                        "objects": [],
                        "filaments": [],
                    },
                )
                base_meta["has_plate_img"] = f"Metadata/plate_{p_idx}.png" in names
                base_meta["has_top_img"] = f"Metadata/top_{p_idx}.png" in names

                gcode_txt = z.read(gcode_name).decode("utf-8", errors="ignore")
                plate_summary, gbin = _parse_gcode_plate(
                    gcode_txt,
                    bed_size=bed_size,
                    plate_meta=base_meta,
                    settings=settings,
                )
                self._atomic_write_bytes(self.cache_dir / f"{key}_plate_{p_idx}.gbin", gbin)
                plates_out.append(plate_summary)

        total_sec = sum(int(p.get("prediction_sec") or 0) for p in plates_out)
        total_g = round(sum(float(p.get("weight_g") or 0) for p in plates_out), 2)
        any_support = any(p["audit"]["has_support"] for p in plates_out)
        any_brim = any(p["audit"]["has_brim"] for p in plates_out)
        any_outside = any(p["audit"]["is_outside"] for p in plates_out)
        any_floating_risk = any(p["audit"].get("has_floating_risk") for p in plates_out)

        return {
            "format": "gcode.3mf",
            "plate_count": len(plates_out),
            "bed_size_mm": bed_size,
            "printer_model": str(settings.get("printer_model") or ""),
            "layer_height": str(settings.get("layer_height") or ""),
            "wall_loops": str(settings.get("wall_loops") or ""),
            "infill_density": str(settings.get("sparse_infill_density") or ""),
            "infill_pattern": str(settings.get("sparse_infill_pattern") or ""),
            "brim_type": str(settings.get("brim_type") or "no_brim"),
            "enable_support": str(settings.get("enable_support") or "0"),
            "support_type": str(settings.get("support_type") or ""),
            "total_prediction_sec": total_sec,
            "total_weight_g": total_g,
            "any_support": any_support,
            "any_brim": any_brim,
            "any_outside": any_outside,
            "any_floating_risk": any_floating_risk,
            "feature_palette": FEATURE_DEFS,
            "plates": plates_out,
        }

    def get_info(self, fp: Path) -> dict:
        _, meta = self._ensure_parsed(fp)
        return meta

    def get_toolpath_file(self, fp: Path, plate: int) -> Path:
        key, meta = self._ensure_parsed(fp)
        valid = {p["index"] for p in meta.get("plates", [])}
        if plate not in valid:
            raise FileNotFoundError(f"Plate {plate} not found")
        gbin = self.cache_dir / f"{key}_plate_{plate}.gbin"
        if not gbin.is_file():
            # Rebuild cache if gbin was pruned
            meta_fp = self.cache_dir / f"{key}_meta.json"
            try:
                meta_fp.unlink()
            except OSError:
                pass
            key, _ = self._ensure_parsed(fp)
            gbin = self.cache_dir / f"{key}_plate_{plate}.gbin"
        return gbin

    def read_plate_image(self, fp: Path, plate: int, kind: str = "plate") -> bytes | None:
        member = f"Metadata/top_{plate}.png" if kind == "top" else f"Metadata/plate_{plate}.png"
        if not zipfile.is_zipfile(fp):
            return None
        with zipfile.ZipFile(fp, "r") as z:
            if member in z.namelist():
                return z.read(member)
        return None
