"""Unit tests for 3D coordinate pin sanitization, Apple Pencil sketch storage, and CadNoteStore persistence."""
from __future__ import annotations

import base64
import tempfile
import unittest
from pathlib import Path

from server.notes import (
    SKETCH_DIR_NAME,
    CadNoteStore,
    decode_sketch_png,
    sanitize_pin_3d,
    sanitize_sketch_meta,
)

# Minimal valid 1x1 transparent PNG
MIN_PNG_B64 = (
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)
MIN_PNG_DATA_URL = f"data:image/png;base64,{MIN_PNG_B64}"


class TestCadNotes(unittest.TestCase):
    def test_sanitize_pin_3d_valid(self):
        pin = sanitize_pin_3d(
            {
                "pos": [12.3456, -4.5, 19.001],
                "normal": [0.0, 0.0, 1.0],
                "part": "  flashlight_clamp_head  ",
                "camera": {"pos": [100, 80, 120], "target": [0, 0, 0]},
                "measure": {"p1": [0, 0, 0], "p2": [3, 4, 0]},
            }
        )
        self.assertIsNotNone(pin)
        self.assertEqual(pin["pos"], [12.35, -4.5, 19.0])
        self.assertEqual(pin["normal"], [0.0, 0.0, 1.0])
        self.assertEqual(pin["part"], "flashlight_clamp_head")
        self.assertEqual(pin["measure"]["dist"], 5.0)
        self.assertEqual(pin["measure"]["delta"], [3.0, 4.0, 0.0])

    def test_sanitize_pin_3d_rejects_bad_input(self):
        self.assertIsNone(sanitize_pin_3d(None))
        self.assertIsNone(sanitize_pin_3d({"pos": [1, 2]}))
        self.assertIsNone(sanitize_pin_3d({"pos": [float("nan"), 0, 0]}))
        # Camera-only pin is valid for sketches that didn't hit a mesh
        cam_only = sanitize_pin_3d({"camera": {"pos": [10, 20, 30], "target": [0, 0, 0]}})
        self.assertIsNotNone(cam_only)
        self.assertNotIn("pos", cam_only)

    def test_decode_and_sanitize_sketch(self):
        raw = decode_sketch_png(MIN_PNG_DATA_URL)
        self.assertTrue(raw.startswith(b"\x89PNG\r\n\x1a\n"))

        with self.assertRaises(ValueError):
            decode_sketch_png("data:image/jpeg;base64,abc")
        with self.assertRaises(ValueError):
            bad_b64 = base64.b64encode(b"not a png").decode("ascii")
            decode_sketch_png(f"data:image/png;base64,{bad_b64}")

        meta = sanitize_sketch_meta(
            {
                "width": 1280,
                "height": 720,
                "stroke_count": 3,
                "hit_count": 18,
                "tools": ["circle", "arrow", "bogus"],
                "parts": ["jaw", "jaw", "base"],
                "bbox_mm": {"min": [20.0, 10.0, 5.0], "max": [10.0, 25.0, 5.0]},
                "dominant_normal": [0.0, 0.0, 1.0],
                "arrows": [{"from": [0, 0, 0], "to": [0, 10, 0], "to_on_surface": False}],
            }
        )
        self.assertEqual(meta["tools"], ["circle", "arrow"])
        self.assertEqual(meta["parts"], ["jaw", "base"])
        self.assertEqual(meta["bbox_mm"]["min"], [10.0, 10.0, 5.0])
        self.assertEqual(meta["bbox_mm"]["max"], [20.0, 25.0, 5.0])
        self.assertEqual(meta["bbox_mm"]["size"], [10.0, 15.0, 0.0])
        self.assertEqual(meta["arrows"][0]["dist_mm"], 10.0)
        self.assertEqual(meta["arrows"][0]["dir"], [0.0, 1.0, 0.0])

    def test_crud_multi_file_isolation(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            f1 = root / "model_a.step"
            f2 = root / "model_b.stl"
            f1.write_text("dummy", encoding="utf-8")
            f2.write_text("dummy", encoding="utf-8")

            changes = []
            store = CadNoteStore(on_change=lambda: changes.append(1))
            n1, notes1 = store.create(
                f1,
                text="壁厚加厚 1mm",
                tag="结构加强",
                device="iPad",
                raw_pin={"pos": [10.1, 20.2, 30.3], "part": "clamp"},
            )
            self.assertEqual(len(notes1), 1)
            self.assertEqual(n1["kind"], "pin")
            self.assertEqual(n1["tag"], "结构加强")
            self.assertEqual(len(store.load(f2)), 0)

            n2, notes2 = store.create(f2, text="倒角加大", tag="invalid_tag")
            self.assertEqual(n2["tag"], "其他")
            self.assertEqual(len(notes2), 1)
            self.assertEqual(len(store.load(f1)), 1)

            upd, after_upd = store.update(f1, n1["id"], resolved=True, text="已加厚 1mm")
            self.assertTrue(upd["resolved"])
            self.assertEqual(after_upd[0]["text"], "已加厚 1mm")

            after_del = store.delete(f1, n1["id"])
            self.assertEqual(len(after_del), 0)
            self.assertEqual(len(store.load(f2)), 1)
            self.assertGreaterEqual(len(changes), 4)

    def test_edit_preserves_annotation_geometry_and_open_counts(self):
        with tempfile.TemporaryDirectory() as td:
            fp = Path(td) / "assembly.step"
            store = CadNoteStore()
            camera = {"pos": [4, 1, 3], "target": [0, 0, 0], "projection": "orthographic",
                      "height": 14.25, "sections": {"Y": {"position": -1.2, "flip": True}}}
            note, _ = store.create(fp, text="检查", raw_pin={"pos": [1, 2, 3], "camera": camera})
            self.assertEqual(note["pin"]["camera"], camera)
            updated, _ = store.update(fp, note["id"], text="  增大间隙 ", tag="干涉间隙")
            self.assertEqual(updated["text"], "增大间隙")
            self.assertEqual(updated["tag"], "干涉间隙")
            self.assertEqual(updated["pin"], note["pin"])
            self.assertEqual(store.counts_in_dir(fp.parent)[fp.name], (1, 1))
            with self.assertRaises(ValueError):
                store.update(fp, note["id"], text="无效修改", tag="invalid")
            self.assertEqual(store.load(fp), [updated])
            store.update(fp, note["id"], resolved=True)
            self.assertEqual(store.counts_in_dir(fp.parent)[fp.name], (1, 0))

    def test_sketch_note_persistence_and_cleanup(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            f1 = root / "part.step"
            f1.write_text("dummy", encoding="utf-8")

            store = CadNoteStore()
            note, notes = store.create(
                f1,
                text="",
                tag="结构加强",
                device="iPad",
                kind="sketch",
                raw_pin={"pos": [15.0, 2.0, 10.0], "camera": {"pos": [50, 50, 50], "target": [0, 0, 0]}},
                raw_sketch={
                    "width": 800,
                    "height": 600,
                    "stroke_count": 2,
                    "tools": ["circle"],
                    "parts": ["body"],
                    "bbox_mm": {"min": [10, 0, 10], "max": [20, 4, 10]},
                },
                sketch_image_data=MIN_PNG_DATA_URL,
            )
            self.assertEqual(len(notes), 1)
            self.assertEqual(note["kind"], "sketch")
            self.assertTrue(note["text"])
            png_path = root / note["sketch"]["file"]
            self.assertTrue(png_path.is_file())

            enriched = store.enrich_note_for_api(f1, "Active/demo/part.step", note)
            self.assertEqual(enriched["sketch"]["abs_path"], str(png_path.resolve()))
            self.assertIn("/api/sketch-image?", enriched["sketch"]["image_url"])

            # Deleting note removes PNG and cleans up empty sketch dir
            store.delete(f1, note["id"])
            self.assertFalse(png_path.exists())
            self.assertFalse((root / SKETCH_DIR_NAME).exists())


if __name__ == "__main__":
    unittest.main()
