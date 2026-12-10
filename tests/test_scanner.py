"""Unit tests for ProjectScanner (structured Active/Archive + flat layouts) and path jail."""
from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from server.http_utils import safe_resolve_project_path
from server.notes import CadNoteStore
from server.scanner import ProjectScanner


class TestScannerAndJail(unittest.TestCase):
    def test_structured_workspace_scan_and_gcode_3mf_index(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            p_step = root / "Active" / "lamp_proj" / "STEP"
            p_print = root / "Active" / "lamp_proj" / "print"
            p_prev = root / "Active" / "lamp_proj" / "previews"
            p_step.mkdir(parents=True)
            p_print.mkdir(parents=True)
            p_prev.mkdir(parents=True)

            (p_step / "clamp.step").write_text("ISO-10303-21;", encoding="utf-8")
            (p_print / "clamp.gcode.3mf").write_bytes(b"zip")  # Indexed as kind='slice'
            (p_prev / "iso.png").write_bytes(b"\x89PNG\r\n\x1a\n")

            store = CadNoteStore()
            scanner = ProjectScanner(root, store, ttl_s=60.0)
            snap, etag = scanner.get_snapshot()
            self.assertTrue(etag)
            self.assertEqual(snap["project_count"], 1)
            self.assertEqual(snap["model_count"], 2)
            self.assertEqual(snap["slice_count"], 1)
            proj = snap["projects"][0]
            self.assertEqual(proj["section"], "Active")
            self.assertEqual(proj["models"][0]["name"], "clamp.step")
            self.assertEqual(proj["models"][0]["kind"], "model")
            self.assertEqual(proj["models"][1]["name"], "clamp.gcode.3mf")
            self.assertEqual(proj["models"][1]["kind"], "slice")
            self.assertEqual(len(proj["previews"]), 1)

    def test_path_jail_blocks_traversal_and_hidden(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td).resolve()
            good = root / "proj" / "part.stl"
            good.parent.mkdir(parents=True)
            good.write_text("solid x", encoding="utf-8")
            git_f = root / ".git" / "config"
            git_f.parent.mkdir(parents=True)
            git_f.write_text("secret", encoding="utf-8")

            self.assertEqual(safe_resolve_project_path(root, "proj/part.stl"), good)
            self.assertIsNone(safe_resolve_project_path(root, "../etc/passwd"))
            self.assertIsNone(safe_resolve_project_path(root, ".git/config"))
            self.assertIsNone(safe_resolve_project_path(root, "proj/part.stl\x00.png"))


if __name__ == "__main__":
    unittest.main()
