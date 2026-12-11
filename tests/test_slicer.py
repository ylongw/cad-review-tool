"""Unit & HTTP integration tests for Bambu/Orca `.gcode.3mf` slicer review & CRG1 binary toolpath."""
from __future__ import annotations

import json
import struct
import tempfile
import threading
import unittest
import zipfile
from pathlib import Path
from urllib.parse import quote
from urllib.request import urlopen

from server.app import create_server
from server.config import ServerConfig
from server.slicer import PARSER_VERSION, SliceInspector


def _make_sample_gcode_3mf(dest: Path, *, with_support: bool = False, with_brim: bool = False) -> None:
    gcode_lines = [
        "; P2S start gcode",
        "M620 M",
        "M83",
        "G90",
        "; CHANGE_LAYER",
        "; Z_HEIGHT: 0.2",
        "G1 Z0.2 F3000",
    ]
    if with_brim:
        gcode_lines += [
            "; FEATURE: Brim",
            "G0 X95 Y95",
            "G1 X125 Y95 E1.2",
            "G1 X125 Y125 E1.2",
        ]
    gcode_lines += [
        "; FEATURE: Outer wall",
        "G0 X100 Y100",
        "G1 X120 Y100 E0.8",
        "G3 X120 Y120 I0 J10 E1.2",  # Test G3 arc tessellation!
        "G1 X100 Y120 E0.8",
        "G1 X100 Y100 E0.8",
        "; CHANGE_LAYER",
        "; Z_HEIGHT: 0.4",
        "G1 Z0.4",
    ]
    if with_support:
        gcode_lines += [
            "; FEATURE: Support",
            "G0 X110 Y110",
            "G1 X115 Y110 E0.5",
        ]
    gcode_lines += [
        "; FEATURE: Outer wall",
        "G0 X100 Y100",
        "G1 X120 Y100 E0.8",
    ]

    slice_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<config>
  <plate>
    <metadata key="index" value="1"/>
    <metadata key="prediction" value="2400"/>
    <metadata key="weight" value="32.5"/>
    <metadata key="outside" value="false"/>
    <metadata key="support_used" value="{'true' if with_support else 'false'}"/>
    <object identify_id="1" name="demo_clamp.stl" skipped="false"/>
    <filament id="1" type="PETG" color="#FFFFFF" used_g="32.5" used_m="10.8" total_load_time="26.0"/>
  </plate>
</config>"""

    proj_cfg = json.dumps(
        {
            "printer_model": "Bambu Lab P2S",
            "printable_area": ["0x0", "256x0", "256x256", "0x256"],
            "brim_type": "outer_only" if with_brim else "no_brim",
            "brim_width": "5" if with_brim else "0",
            "layer_height": "0.2",
            "wall_loops": "3",
        }
    )

    with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as z:
        z.writestr("Metadata/plate_1.gcode", "\n".join(gcode_lines))
        z.writestr("Metadata/slice_info.config", slice_xml)
        z.writestr("Metadata/project_settings.config", proj_cfg)
        z.writestr("Metadata/plate_1.png", b"\x89PNG\r\n\x1a\nfake")


class TestSlicerReview(unittest.TestCase):
    def test_parse_clean_vs_support_brim_alerts(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            inspector = SliceInspector(root / ".cad_cache")

            clean_fp = root / "clean.gcode.3mf"
            _make_sample_gcode_3mf(clean_fp, with_support=False, with_brim=False)
            info = inspector.get_info(clean_fp)
            self.assertEqual(info["plate_count"], 1)
            self.assertEqual(info["bed_size_mm"], [256.0, 256.0])
            self.assertFalse(info["any_support"])
            self.assertFalse(info["any_brim"])
            p1 = info["plates"][0]
            self.assertEqual(p1["layer_count"], 2)
            self.assertTrue(p1["audit"]["ams_load_ok"])
            self.assertTrue(p1["has_plate_img"])
            # Arc G3 should have tessellated into multiple segments (> 5 total)
            self.assertGreater(p1["segment_count"], 5)

            gbin = inspector.get_toolpath_file(clean_fp, 1).read_bytes()
            magic, ver, nlayers, nsegs, bx, by, maxz, _ = struct.unpack_from("<4sIIIfffI", gbin, 0)
            self.assertEqual(magic, b"CRG1")
            self.assertEqual(ver, PARSER_VERSION)
            self.assertEqual(nlayers, 2)
            self.assertEqual(nsegs, p1["segment_count"])
            self.assertAlmostEqual(bx, 256.0)
            self.assertAlmostEqual(maxz, 0.4, places=2)

            bad_fp = root / "with_brim_support.gcode.3mf"
            _make_sample_gcode_3mf(bad_fp, with_support=True, with_brim=True)
            bad_info = inspector.get_info(bad_fp)
            self.assertTrue(bad_info["any_support"])
            self.assertTrue(bad_info["any_brim"])
            self.assertFalse(bad_info["any_floating_risk"])

            # Floating mid-air island on Layer 2 with zero support -> MUST trigger has_floating_risk!
            float_fp = root / "floating_spaghetti.gcode.3mf"
            gcode_float = [
                "; P2S start gcode",
                "M620 M",
                "M83",
                "G90",
                "; CHANGE_LAYER",
                "; Z_HEIGHT: 0.2",
                "; FEATURE: Outer wall",
                "G0 X50 Y50",
                "G1 X70 Y50 E1.0",
                "G1 X70 Y70 E1.0",
                "G1 X50 Y70 E1.0",
                "G1 X50 Y50 E1.0",
                "; CHANGE_LAYER",
                "; Z_HEIGHT: 0.4",
                "; FEATURE: Outer wall",
                # Completely disconnected 12x12mm island floating in mid-air at X=140..152!
                "G0 X140 Y140",
                "G1 X152 Y140 E1.0",
                "G1 X152 Y152 E1.0",
                "G1 X140 Y152 E1.0",
                "G1 X140 Y140 E1.0",
            ]
            with zipfile.ZipFile(float_fp, "w") as z:
                z.writestr("Metadata/plate_1.gcode", "\n".join(gcode_float))
                z.writestr(
                    "Metadata/slice_info.config",
                    '<config><plate><metadata key="index" value="1"/><metadata key="support_used" value="false"/></plate></config>',
                )
            f_info = inspector.get_info(float_fp)
            self.assertTrue(f_info["any_floating_risk"])
            self.assertEqual(f_info["plates"][0]["audit"]["floating_issues"][0]["kind"], "FLOATING_ISLAND")

    def test_http_slice_endpoints(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            pdir = root / "Active" / "demo_proj" / "print"
            pdir.mkdir(parents=True)
            rel = "Active/demo_proj/print/plate1.gcode.3mf"
            _make_sample_gcode_3mf(pdir / "plate1.gcode.3mf", with_support=True, with_brim=False)

            cfg = ServerConfig(host="127.0.0.1", port=0, projects_root=root, cache_dir=root / ".cad_cache", cad_bin="")
            httpd, _ = create_server(cfg)
            port = httpd.server_address[1]
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                base = f"http://127.0.0.1:{port}"
                with urlopen(f"{base}/api/slice-info/{quote(rel)}", timeout=5) as r:
                    data = json.loads(r.read())
                    self.assertEqual(data["plate_count"], 1)
                    self.assertTrue(data["any_support"])
                    self.assertFalse(data["any_brim"])
                with urlopen(f"{base}/api/slice-toolpath/{quote(rel)}?plate=1", timeout=5) as r:
                    raw = r.read()
                    self.assertEqual(raw[:4], b"CRG1")
                with urlopen(f"{base}/api/slice-image/{quote(rel)}?plate=1&kind=plate", timeout=5) as r:
                    self.assertEqual(r.headers["Content-Type"], "image/png")
                    self.assertTrue(r.read().startswith(b"\x89PNG"))
            finally:
                httpd.shutdown()
                httpd.server_close()
                t.join(timeout=2)


if __name__ == "__main__":
    unittest.main()
