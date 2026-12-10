"""HTTP helpers: strict path jail, ETag/304 negotiation, gzip compression, and fast file streaming."""
from __future__ import annotations

import gzip
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler
import json
import mimetypes
from pathlib import Path
from urllib.parse import quote, unquote

from .scanner import BLOCKED_DIR_NAMES

COMPRESSIBLE_PREFIXES = (
    "text/",
    "application/javascript",
    "application/json",
    "application/x-cad-toolpath",
    "image/svg+xml",
    "model/gltf-binary",
    "model/stl",
)


def safe_resolve_project_path(projects_root: Path, rel: str) -> Path | None:
    if not rel:
        return None
    rel_clean = unquote(rel).lstrip("/")
    if "\x00" in rel_clean:
        return None
    try:
        root_resolved = projects_root.resolve()
        full = (root_resolved / rel_clean).resolve()
        if full == root_resolved or full.is_relative_to(root_resolved):
            rel_parts = full.relative_to(root_resolved).parts
            if any(p in BLOCKED_DIR_NAMES for p in rel_parts):
                return None
            return full
    except Exception:
        return None
    return None


def accepts_gzip(handler: BaseHTTPRequestHandler) -> bool:
    ae = handler.headers.get("Accept-Encoding", "")
    return "gzip" in ae.lower()


def etag_matches(handler: BaseHTTPRequestHandler, etag: str) -> bool:
    inm = handler.headers.get("If-None-Match", "")
    if not inm or not etag:
        return False
    return any(tag.strip() in (etag, "*") for tag in inm.split(","))


def send_json(
    handler: BaseHTTPRequestHandler,
    obj,
    *,
    status: HTTPStatus = HTTPStatus.OK,
    etag: str | None = None,
    cache_control: str = "no-store",
    head_only: bool = False,
):
    if etag and status == HTTPStatus.OK and etag_matches(handler, etag):
        handler.send_response(HTTPStatus.NOT_MODIFIED)
        handler.send_header("ETag", etag)
        handler.send_header("Cache-Control", cache_control)
        handler.send_header("Content-Length", "0")
        handler.end_headers()
        return

    raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    use_gzip = len(raw) > 512 and accepts_gzip(handler)
    payload = gzip.compress(raw, compresslevel=5) if use_gzip else raw

    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(payload)))
    handler.send_header("Cache-Control", cache_control)
    if etag:
        handler.send_header("ETag", etag)
    if use_gzip:
        handler.send_header("Content-Encoding", "gzip")
        handler.send_header("Vary", "Accept-Encoding")
    handler.end_headers()
    if not head_only:
        handler.wfile.write(payload)


def read_json_body(handler: BaseHTTPRequestHandler, *, max_bytes: int = 1 << 20) -> dict | None:
    clen = int(handler.headers.get("Content-Length", "0") or "0")
    body_raw = handler.rfile.read(min(clen, max_bytes)) if clen > 0 else b"{}"
    try:
        data = json.loads(body_raw.decode("utf-8"))
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def guess_content_type(fp: Path) -> str:
    ext = fp.suffix.lower()
    overrides = {
        ".glb": "model/gltf-binary",
        ".gltf": "model/gltf+json",
        ".stl": "model/stl",
        ".step": "application/step",
        ".stp": "application/step",
        ".3mf": "model/3mf",
        ".xbf": "application/octet-stream",
        ".gbin": "application/x-cad-toolpath",
        ".webp": "image/webp",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".js": "application/javascript; charset=utf-8",
        ".mjs": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
    }
    if ext in overrides:
        return overrides[ext]
    ctype, _ = mimetypes.guess_type(str(fp))
    return ctype or "application/octet-stream"


def serve_file(
    handler: BaseHTTPRequestHandler,
    fp: Path,
    *,
    head_only: bool = False,
    download: bool = False,
    download_name: str | None = None,
    cache_control: str | None = None,
    allow_gzip: bool = True,
    extra_headers: dict[str, str] | None = None,
):
    if not fp.is_file():
        send_json(handler, {"error": "File not found"}, status=HTTPStatus.NOT_FOUND)
        return

    st = fp.stat()
    file_size = st.st_size
    ctype = guess_content_type(fp)
    etag = f'"{st.st_ino}-{file_size}-{st.st_mtime_ns}"'
    cc = cache_control if cache_control is not None else (
        "public, max-age=3600" if "/vendor/" in fp.as_posix() else "no-cache"
    )

    if not download and etag_matches(handler, etag):
        handler.send_response(HTTPStatus.NOT_MODIFIED)
        handler.send_header("ETag", etag)
        handler.send_header("Cache-Control", cc)
        if extra_headers:
            for k, v in extra_headers.items():
                handler.send_header(k, v)
        handler.send_header("Content-Length", "0")
        handler.end_headers()
        return

    is_compressible = allow_gzip and not download and ctype.startswith(COMPRESSIBLE_PREFIXES)
    if is_compressible and 512 < file_size <= (16 << 20) and accepts_gzip(handler):
        payload = gzip.compress(fp.read_bytes(), compresslevel=5)
        handler.send_response(HTTPStatus.OK)
        handler.send_header("Content-Type", ctype)
        handler.send_header("Content-Encoding", "gzip")
        handler.send_header("Vary", "Accept-Encoding")
        handler.send_header("Content-Length", str(len(payload)))
        handler.send_header("ETag", etag)
        handler.send_header("Cache-Control", cc)
        if extra_headers:
            for k, v in extra_headers.items():
                handler.send_header(k, v)
        handler.end_headers()
        if not head_only:
            handler.wfile.write(payload)
        return

    handler.send_response(HTTPStatus.OK)
    handler.send_header("Content-Type", ctype)
    handler.send_header("Content-Length", str(file_size))
    handler.send_header("ETag", etag)
    handler.send_header("Cache-Control", cc)
    if extra_headers:
        for k, v in extra_headers.items():
            handler.send_header(k, v)
    if download:
        fn = quote(download_name or fp.name)
        handler.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{fn}")
    handler.end_headers()

    if head_only or file_size == 0:
        return

    chunk_size = 512 * 1024
    try:
        with fp.open("rb") as f:
            while True:
                buf = f.read(chunk_size)
                if not buf:
                    break
                handler.wfile.write(buf)
    except (BrokenPipeError, ConnectionResetError, TimeoutError):
        pass
