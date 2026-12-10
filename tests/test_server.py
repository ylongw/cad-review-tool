"""End-to-end HTTP integration tests for cad-review-tool REST API, STL viewing, notes CRUD & ETag/304."""
from __future__ import annotations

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

    def test_path_traversal_rejected(self):
        with self.assertRaises(HTTPError) as ctx:
            self._req("/api/raw/../../etc/passwd")
        self.assertEqual(ctx.exception.code, 404)
        ctx.exception.close()


if __name__ == "__main__":
    unittest.main()
