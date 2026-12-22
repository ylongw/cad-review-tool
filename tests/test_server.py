"""End-to-end HTTP integration tests for cad-review-tool REST API, STL viewing, notes CRUD & ETag/304."""
from __future__ import annotations

import hashlib
import json
import struct
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen

from server.app import create_server
from server.config import ServerConfig


def _write_min_binary_stl(fp: Path) -> None:
    """Write a valid 1-triangle binary STL file."""
    header = b"test binary stl".ljust(80, b"\x00")
    tri = struct.pack("<12fH", 0, 0, 1, 0, 0, 0, 10, 0, 0, 0, 10, 0, 0)
    fp.write_bytes(header + struct.pack("<I", 1) + tri)


class TestCadReviewServer(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.root = Path(self._td.name)
        proj = self.root / "Active" / "demo_bracket" / "STL"
        proj.mkdir(parents=True)
        self.stl_rel = "Active/demo_bracket/STL/bracket.stl"
        _write_min_binary_stl(proj / "bracket.stl")

        cfg = ServerConfig(
            host="127.0.0.1",
            port=0,
            projects_root=self.root,
            cache_dir=self.root / ".cad_cache",
            cad_bin="",
        )
        self.httpd, self.app = create_server(cfg)
        self.port = self.httpd.server_address[1]
        self.base = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=2)
        self._td.cleanup()

    def _req(self, path: str, method: str = "GET", body: dict | None = None, headers: dict | None = None):
        data = json.dumps(body).encode("utf-8") if body is not None else None
        hdrs = {"Content-Type": "application/json"} if data is not None else {}
        if headers:
            hdrs.update(headers)
        req = Request(self.base + path, data=data, method=method, headers=hdrs)
        return urlopen(req, timeout=5)

    def test_info_projects_etag_and_model_stream(self):
        with self._req("/api/info") as r:
            info = json.loads(r.read())
            self.assertEqual(info["name"], "cad-review-tool")
            self.assertIn("urls", info)

        with self._req("/api/projects") as r:
            etag = r.headers["ETag"]
            data = json.loads(r.read())
            self.assertEqual(data["model_count"], 1)

        with self.assertRaises(HTTPError) as ctx:
            self._req("/api/projects", headers={"If-None-Match": etag})
        self.assertEqual(ctx.exception.code, 304)
        ctx.exception.close()

        with self._req(f"/api/model-view/{quote(self.stl_rel)}") as r:
            self.assertEqual(r.headers["X-Model-Format"], "stl")
            raw = r.read()
            self.assertEqual(len(raw), 134)

        with self._req(f"/api/model-meta/{quote(self.stl_rel)}") as r:
            meta = json.loads(r.read())
            self.assertEqual(meta["triangles"], 1)
            self.assertEqual(meta["bounds_mm"], [10.0, 10.0, 0.0])

    def test_notes_crud_roundtrip(self):
        payload = {
            "file": self.stl_rel,
            "text": "孔径加大 0.2mm",
            "tag": "尺寸修改",
            "device": "iPad",
            "pin": {"pos": [5.0, 2.5, 0.0], "normal": [0, 0, 1], "part": "stl_body"},
        }
        with self._req("/api/notes", method="POST", body=payload) as r:
            self.assertEqual(r.status, 201)
            created = json.loads(r.read())
            note_id = created["note"]["id"]
            self.assertEqual(len(created["notes"]), 1)

        with self._req(f"/api/notes?file={quote(self.stl_rel)}") as r:
            listed = json.loads(r.read())
            self.assertEqual(listed["notes"][0]["pin"]["pos"], [5.0, 2.5, 0.0])

        with self._req(
            f"/api/notes/{note_id}",
            method="PATCH",
            body={"file": self.stl_rel, "resolved": True},
        ) as r:
            patched = json.loads(r.read())
            self.assertTrue(patched["note"]["resolved"])

        with self._req(f"/api/notes/{note_id}?file={quote(self.stl_rel)}", method="DELETE") as r:
            deleted = json.loads(r.read())
            self.assertEqual(len(deleted["notes"]), 0)

    def test_sketch_note_http_roundtrip_and_security(self):
        png_data_url = (
            "data:image/png;base64,"
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
        )
        payload = {
            "file": self.stl_rel,
            "kind": "sketch",
            "text": "把这个面挖个圆洞",
            "tag": "结构加强",
            "device": "iPad",
            "pin": {
                "pos": [5.0, 5.0, 0.0],
                "normal": [0, 0, 1],
                "part": "stl_body",
                "camera": {"pos": [20, 20, 20], "target": [5, 5, 0]},
            },
            "sketch": {
                "width": 640,
                "height": 480,
                "stroke_count": 2,
                "tools": ["circle", "arrow"],
                "parts": ["stl_body"],
                "bbox_mm": {"min": [2.0, 2.0, 0.0], "max": [8.0, 8.0, 0.0]},
                "dominant_normal": [0, 0, 1],
                "arrows": [{"from": [5.0, 5.0, 0.0], "to": [10.0, 5.0, 0.0], "to_on_surface": True}],
            },
            "sketch_image": png_data_url,
        }
        with self._req("/api/notes", method="POST", body=payload) as r:
            self.assertEqual(r.status, 201)
            created = json.loads(r.read())
            note = created["note"]
            self.assertEqual(note["kind"], "sketch")
            img_url = note["sketch"]["image_url"]
            self.assertTrue(Path(note["sketch"]["abs_path"]).is_file())

        # Fetch saved PNG over HTTP
        with self._req(img_url) as r:
            self.assertEqual(r.headers["Content-Type"], "image/png")
            raw = r.read()
            self.assertTrue(raw.startswith(b"\x89PNG\r\n\x1a\n"))

        # Scanner must ignore cad_review_sketches/
        with self._req("/api/projects") as r:
            proj_data = json.loads(r.read())
            self.assertEqual(proj_data["model_count"], 1)
            self.assertEqual(proj_data["note_count"], 1)

        # Reject invalid sketch PNG payload with 400
        with self.assertRaises(HTTPError) as bad_ctx:
            self._req(
                "/api/notes",
                method="POST",
                body={"file": self.stl_rel, "kind": "sketch", "sketch_image": "not-a-png"},
            )
        self.assertEqual(bad_ctx.exception.code, 400)
        bad_ctx.exception.close()

        # Reject path traversal on /api/sketch-image
        with self.assertRaises(HTTPError) as trav_ctx:
            self._req(f"/api/sketch-image?file={quote(self.stl_rel)}&name=../../etc/passwd")
        self.assertEqual(trav_ctx.exception.code, 404)
        trav_ctx.exception.close()

        # Deleting sketch note also deletes the PNG
        with self._req(f"/api/notes/{note['id']}?file={quote(self.stl_rel)}", method="DELETE") as r:
            deleted = json.loads(r.read())
            self.assertEqual(len(deleted["notes"]), 0)

        with self.assertRaises(HTTPError) as gone_ctx:
            self._req(img_url)
        self.assertEqual(gone_ctx.exception.code, 404)
        gone_ctx.exception.close()

    def test_edit_note_and_reject_invalid_fields_atomically(self):
        with self._req("/api/notes", "POST", {"file": self.stl_rel, "text": "初稿"}) as r:
            note = json.load(r)["note"]
        path = f"/api/notes/{note['id']}"
        body = {"file": self.stl_rel, "text": "调整厚度", "tag": "结构加强", "resolved": True}
        with self._req(path, "PATCH", body) as r:
            updated = json.load(r)["note"]
        self.assertEqual((updated["text"], updated["tag"]), ("调整厚度", "结构加强"))
        for invalid in ({"text": " "}, {"text": []}, {"tag": None}, {"tag": "错误"}, {"text": "a" * 2001}):
            with self.assertRaises(HTTPError) as ctx:
                self._req(path, "PATCH", {**body, "resolved": False, **invalid})
            self.assertEqual(ctx.exception.code, 400)
            ctx.exception.close()
        with self._req("/api/projects") as r:
            project = json.load(r)["projects"][0]
        self.assertEqual((project["note_count"], project["open_note_count"]), (1, 0))
        with self._req(f"/api/notes?file={quote(self.stl_rel)}") as r:
            self.assertEqual(json.load(r)["notes"], [updated])

    def test_cad_gate_matching_read_only_and_missing(self):
        path = f"/api/cad-report/{quote(self.stl_rel)}"
        reports = self.root / "Active/demo_bracket/reports"
        reports.mkdir()
        with self._req(path) as r:
            self.assertIsNone(json.load(r)["report"])
        data = {
            "ok": True, "id": "part",
            "documents": {"part": {"bounds": {"size": [10, 10, 1]}, "support_mm3": 3}},
            "checks": [{"operation": "dfm", "findings": [{"severity": "warning", "message": "薄壁"}]},
                       {"operation": "interference", "overlaps": []}],
            "mesh_readback": {"STL/bracket.stl": {"watertight": True, "triangles": 20}},
            "sha256": {"STL/bracket.stl": "outdated"},
        }
        report = reports / "bracket.cad.json"
        report.write_text(json.dumps(data))
        with self._req(path) as r:
            result = json.load(r)["report"]
        self.assertEqual(result["size_mm"], [10, 10, 1])
        self.assertFalse(result["matches_export"])
        self.assertEqual(result["checks"][0]["findings"], ["薄壁"])
        self.assertFalse(result["checks"][1]["incomplete"])
        self.assertTrue(result["meshes"][0]["watertight"])
        with self.assertRaises(HTTPError) as ctx:
            self._req(path, "POST")
        ctx.exception.close()
        self.assertEqual(json.loads(report.read_text()), data)
        report.write_text("invalid")
        with self._req(path) as r:
            self.assertIsNone(json.load(r)["report"])
        report.unlink()
        other = self.root / "Active/other/reports/bracket.cad.json"
        other.parent.mkdir(parents=True)
        other.write_text(json.dumps(data))
        report.symlink_to(other)
        with self._req(path) as r:
            self.assertIsNone(json.load(r)["report"])

    def test_cad_gate_flat_projects_and_export_identity(self):
        # The same stem can occur in a second project and in an older export directory.
        self.root.joinpath("Active").rename(self.root / "workspace")
        project = self.root / "workspace"
        model = project / "STL/bracket.stl"
        model.parent.mkdir()
        _write_min_binary_stl(model)
        digest = hashlib.sha256(model.read_bytes()).hexdigest()
        data = {"ok": True, "sha256": {"STL/bracket.stl": digest}}
        reports = project / "reports"
        reports.mkdir()
        (reports / "bracket.cad.json").write_text(json.dumps(data))
        with self._req("/api/cad-report/workspace/STL/bracket.stl") as r:
            self.assertTrue(json.load(r)["report"]["matches_export"])
        with self._req("/api/cad-report/workspace/demo_bracket/STL/bracket.stl") as r:
            self.assertFalse(json.load(r)["report"]["matches_export"])
        other = self.root / "other/bracket.stl"
        other.parent.mkdir()
        _write_min_binary_stl(other)
        with self._req("/api/cad-report/other/bracket.stl") as r:
            self.assertIsNone(json.load(r)["report"])

    def test_path_traversal_rejected(self):
        with self.assertRaises(HTTPError) as ctx:
            self._req("/api/raw/../../etc/passwd")
        self.assertEqual(ctx.exception.code, 404)
        ctx.exception.close()


if __name__ == "__main__":
    unittest.main()
