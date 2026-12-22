"""Threaded HTTP application & REST/SPA router for cad-review-tool."""
from __future__ import annotations

from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from . import __version__
from .config import ServerConfig, get_local_addresses
from .converter import ModelConverter
from .http_utils import read_json_body, safe_resolve_project_path, send_json, serve_file
from .notes import VALID_TAGS, CadNoteStore
from .reports import read_report
from .scanner import ProjectScanner
from .slicer import SliceInspector


class CadReviewApp:
    """Holds server configuration, cached scanner, STEP->GLB converter, slicer inspector, and 3D note store."""

    def __init__(self, config: ServerConfig):
        self.config = config
        self.converter = ModelConverter(config.cache_dir, cad_bin=config.cad_bin)
        self.slicer = SliceInspector(config.cache_dir)
        self.note_store = CadNoteStore(on_change=self._on_notes_changed)
        self.scanner = ProjectScanner(config.projects_root, self.note_store, ttl_s=config.scan_ttl_s)

    def _on_notes_changed(self) -> None:
        self.scanner.invalidate()

    def is_authorized(self, handler: BaseHTTPRequestHandler, qs: dict[str, list[str]]) -> bool:
        token = self.config.auth_token
        if not token:
            return True
        auth = handler.headers.get("Authorization", "")
        if auth.startswith("Bearer ") and auth[7:].strip() == token:
            return True
        q_tok = (qs.get("token") or [""])[0].strip()
        if q_tok == token:
            return True
        return False


def make_handler_class(app: CadReviewApp) -> type[BaseHTTPRequestHandler]:
    class CadReviewHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt: str, *args) -> None:
            # Quiet routine 200/304 noise; keep errors visible
            if args and len(args) >= 2 and str(args[1]).startswith(("4", "5")):
                super().log_message(fmt, *args)

        def _parsed(self):
            u = urlparse(self.path)
            return u.path, parse_qs(u.query, keep_blank_values=True)

        def _require_auth(self, qs) -> bool:
            if app.is_authorized(self, qs):
                return True
            send_json(self, {"error": "Unauthorized"}, status=HTTPStatus.UNAUTHORIZED)
            return False

        def do_HEAD(self) -> None:
            self._handle_get(head_only=True)

        def do_GET(self) -> None:
            self._handle_get(head_only=False)

        def _handle_get(self, *, head_only: bool) -> None:
            path, qs = self._parsed()

            # Static assets & SPA entry (served without API token so token modal/query works)
            if path in ("/", "/index.html"):
                serve_file(
                    self,
                    app.config.static_dir / "index.html",
                    head_only=head_only,
                    cache_control="no-cache",
                )
                return

            if path.startswith("/static/"):
                rel = unquote(path[len("/static/"):]).lstrip("/")
                try:
                    fp = (app.config.static_dir / rel).resolve()
                    if not fp.is_relative_to(app.config.static_dir.resolve()):
                        send_json(self, {"error": "Forbidden"}, status=HTTPStatus.FORBIDDEN, head_only=head_only)
                        return
                except Exception:
                    send_json(self, {"error": "Bad path"}, status=HTTPStatus.BAD_REQUEST, head_only=head_only)
                    return
                serve_file(self, fp, head_only=head_only)
                return

            if not self._require_auth(qs):
                return

            if path == "/api/info":
                net = get_local_addresses()
                port = app.config.port
                urls = [f"http://{net['local_hostname']}:{port}"]
                for addr in net["addresses"]:
                    urls.append(f"http://{addr['ip']}:{port}")
                send_json(
                    self,
                    {
                        "name": "cad-review-tool",
                        "version": __version__,
                        "port": port,
                        "root_name": app.config.projects_root.name,
                        "cad_converter_available": app.converter.available,
                        "supports_sketch": True,
                        "valid_tags": list(VALID_TAGS),
                        "local_hostname": net["local_hostname"],
                        "addresses": net["addresses"],
                        "urls": urls,
                    },
                    head_only=head_only,
                )
                return

            if path == "/api/projects":
                payload, etag = app.scanner.get_snapshot()
                send_json(self, payload, etag=etag, cache_control="no-cache", head_only=head_only)
                return

            if path == "/api/notes":
                rel = (qs.get("file") or [""])[0]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                notes = app.note_store.enrich_notes_for_api(fp, rel, app.note_store.load(fp))
                send_json(self, {"file": rel, "notes": notes}, head_only=head_only)
                return

            if path == "/api/sketch-image":
                rel = (qs.get("file") or [""])[0]
                name = (qs.get("name") or [""])[0]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                img_fp = app.note_store.resolve_sketch_path(fp, name)
                if img_fp is None or not img_fp.is_file():
                    send_json(self, {"error": "Sketch image not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                dl = (qs.get("download") or ["0"])[0] in ("1", "true", "yes")
                serve_file(self, img_fp, head_only=head_only, download=dl, cache_control="no-cache", allow_gzip=False)
                return

            if path.startswith("/api/cad-report/"):
                rel = path[len("/api/cad-report/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                report = read_report(app.config.projects_root, fp)
                send_json(self, {"report": report}, head_only=head_only)
                return

            if path.startswith("/api/model-meta/"):
                rel = path[len("/api/model-meta/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                meta = app.converter.probe_meta(fp)
                send_json(self, {"file": unquote(rel), **meta}, head_only=head_only)
                return

            if path.startswith("/api/model-view/"):
                rel = path[len("/api/model-view/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                try:
                    view_fp, fmt, converted = app.converter.resolve_viewable(fp)
                except ValueError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.UNPROCESSABLE_ENTITY, head_only=head_only)
                    return
                except RuntimeError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.INTERNAL_SERVER_ERROR, head_only=head_only)
                    return
                serve_file(
                    self,
                    view_fp,
                    head_only=head_only,
                    cache_control="no-cache",
                    extra_headers={
                        "X-Model-Format": fmt,
                        "X-Cad-Converted": "1" if converted else "0",
                    },
                )
                return

            if path.startswith("/api/slice-info/"):
                rel = path[len("/api/slice-info/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Slice file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                try:
                    info = app.slicer.get_info(fp)
                except ValueError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.UNPROCESSABLE_ENTITY, head_only=head_only)
                    return
                except Exception as e:
                    send_json(self, {"error": f"解析切片失败: {e}"}, status=HTTPStatus.INTERNAL_SERVER_ERROR, head_only=head_only)
                    return
                send_json(self, {"file": unquote(rel), **info}, head_only=head_only)
                return

            if path.startswith("/api/slice-toolpath/"):
                rel = path[len("/api/slice-toolpath/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Slice file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                try:
                    plate = int((qs.get("plate") or ["1"])[0])
                except ValueError:
                    plate = 1
                try:
                    gbin_fp = app.slicer.get_toolpath_file(fp, plate)
                except FileNotFoundError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                except ValueError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.UNPROCESSABLE_ENTITY, head_only=head_only)
                    return
                serve_file(
                    self,
                    gbin_fp,
                    head_only=head_only,
                    cache_control="no-cache",
                    extra_headers={"X-Slice-Plate": str(plate)},
                )
                return

            if path.startswith("/api/slice-image/"):
                rel = path[len("/api/slice-image/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Slice file not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                try:
                    plate = int((qs.get("plate") or ["1"])[0])
                except ValueError:
                    plate = 1
                kind = (qs.get("kind") or ["plate"])[0]
                png = app.slicer.read_plate_image(fp, plate, kind=kind)
                if not png:
                    send_json(self, {"error": "Plate image not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                self.send_response(HTTPStatus.OK)
                self.send_header("Content-Type", "image/png")
                self.send_header("Content-Length", str(len(png)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                if not head_only:
                    self.wfile.write(png)
                return

            if path.startswith("/api/raw/"):
                rel = path[len("/api/raw/"):]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "File not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)
                    return
                dl = (qs.get("download") or ["0"])[0] in ("1", "true", "yes")
                serve_file(self, fp, head_only=head_only, download=dl)
                return

            send_json(self, {"error": "Not found"}, status=HTTPStatus.NOT_FOUND, head_only=head_only)

        def do_POST(self) -> None:
            path, qs = self._parsed()
            if not self._require_auth(qs):
                return

            if path == "/api/rescan":
                payload, etag = app.scanner.get_snapshot(force=True)
                send_json(self, payload, etag=etag)
                return

            if path == "/api/notes":
                body = read_json_body(self, max_bytes=8 << 20)
                if body is None:
                    send_json(self, {"error": "Invalid JSON body"}, status=HTTPStatus.BAD_REQUEST)
                    return
                rel = str(body.get("file") or "")
                kind = str(body.get("kind") or "pin").strip().lower()
                text = str(body.get("text") or "").strip()
                if kind != "sketch" and not text:
                    send_json(self, {"error": "Note text is required"}, status=HTTPStatus.BAD_REQUEST)
                    return
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND)
                    return
                try:
                    note, all_notes = app.note_store.create(
                        fp,
                        text=text,
                        tag=str(body.get("tag") or "其他"),
                        device=str(body.get("device") or ""),
                        raw_pin=body.get("pin"),
                        kind=kind,
                        raw_sketch=body.get("sketch"),
                        sketch_image_data=body.get("sketch_image"),
                    )
                except ValueError as e:
                    send_json(self, {"error": str(e)}, status=HTTPStatus.BAD_REQUEST)
                    return
                enriched_note = app.note_store.enrich_note_for_api(fp, rel, note)
                enriched_all = app.note_store.enrich_notes_for_api(fp, rel, all_notes)
                send_json(self, {"note": enriched_note, "notes": enriched_all}, status=HTTPStatus.CREATED)
                return

            send_json(self, {"error": "Not found"}, status=HTTPStatus.NOT_FOUND)

        def do_PATCH(self) -> None:
            path, qs = self._parsed()
            if not self._require_auth(qs):
                return

            if path.startswith("/api/notes/"):
                note_id = unquote(path[len("/api/notes/"):]).strip()
                body = read_json_body(self)
                if body is None:
                    send_json(self, {"error": "Invalid JSON body"}, status=HTTPStatus.BAD_REQUEST)
                    return
                rel = str(body.get("file") or "")
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND)
                    return
                if any(key in body and not isinstance(body[key], str) for key in ("text", "tag")):
                    send_json(self, {"error": "正文和标签须为字符串"}, status=HTTPStatus.BAD_REQUEST)
                    return
                try:
                    updated, all_notes = app.note_store.update(
                        fp,
                        note_id,
                        text=body["text"] if "text" in body else None,
                        tag=body["tag"] if "tag" in body else None,
                        resolved=body["resolved"] if "resolved" in body else None,
                        pin_present="pin" in body,
                        raw_pin=body.get("pin"),
                    )
                except ValueError as exc:
                    send_json(self, {"error": str(exc)}, status=HTTPStatus.BAD_REQUEST)
                    return
                if updated is None:
                    send_json(self, {"error": "Note not found"}, status=HTTPStatus.NOT_FOUND)
                    return
                enriched_upd = app.note_store.enrich_note_for_api(fp, rel, updated)
                enriched_all = app.note_store.enrich_notes_for_api(fp, rel, all_notes)
                send_json(self, {"note": enriched_upd, "notes": enriched_all})
                return

            send_json(self, {"error": "Not found"}, status=HTTPStatus.NOT_FOUND)

        def do_DELETE(self) -> None:
            path, qs = self._parsed()
            if not self._require_auth(qs):
                return

            if path.startswith("/api/notes/"):
                note_id = unquote(path[len("/api/notes/"):]).strip()
                rel = (qs.get("file") or [""])[0]
                fp = safe_resolve_project_path(app.config.projects_root, rel)
                if not fp or not fp.is_file():
                    send_json(self, {"error": "Model file not found"}, status=HTTPStatus.NOT_FOUND)
                    return
                all_notes = app.note_store.delete(fp, note_id)
                enriched_all = app.note_store.enrich_notes_for_api(fp, rel, all_notes)
                send_json(self, {"deleted": note_id, "notes": enriched_all})
                return

            send_json(self, {"error": "Not found"}, status=HTTPStatus.NOT_FOUND)

    return CadReviewHandler


def create_server(config: ServerConfig) -> tuple[ThreadingHTTPServer, CadReviewApp]:
    app = CadReviewApp(config)
    handler_cls = make_handler_class(app)

    class ReusableThreadingHTTPServer(ThreadingHTTPServer):
        allow_reuse_address = True
        daemon_threads = True

    httpd = ReusableThreadingHTTPServer((config.host, config.port), handler_cls)
    return httpd, app
