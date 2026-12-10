"""Unit tests for 3D coordinate pin sanitization and multi-file CadNoteStore persistence."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from server.notes import CadNoteStore, sanitize_pin_3d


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


if __name__ == "__main__":
    unittest.main()
