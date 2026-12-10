"""Configuration loading (CLI > Env > JSON > defaults) and cached LAN address detection."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
import json
import os
from pathlib import Path
import platform
import re
import shutil
import socket
import subprocess
import threading
import time

REPO_ROOT = Path(__file__).resolve().parent.parent
STATIC_DIR = REPO_ROOT / "static"


def discover_cad_bin(explicit: str = "") -> str:
    """Locate the optional `cad` CLI (text-to-cad) for on-demand STEP/XBF/3MF -> GLB conversion."""
    candidates = [
        explicit.strip(),
        os.environ.get("CAD_REVIEW_CAD_BIN", "").strip(),
        shutil.which("cad") or "",
        str(Path.home() / ".local" / "bin" / "cad"),
        str(Path.home() / ".local" / "bin" / "cad.exe"),
    ]
    for cand in candidates:
        if cand and Path(cand).is_file():
            return str(Path(cand).resolve())
    return ""


@dataclass
class ServerConfig:
    host: str = "0.0.0.0"
    port: int = 8766
    projects_root: Path = Path.cwd()
    cache_dir: Path = REPO_ROOT / ".cad_cache"
    cad_bin: str = ""
    auth_token: str = ""
    scan_ttl_s: float = 5.0
    static_dir: Path = STATIC_DIR

    def __post_init__(self) -> None:
        self.projects_root = Path(self.projects_root).expanduser().resolve()
        self.cache_dir = Path(self.cache_dir).expanduser().resolve()
        self.static_dir = Path(self.static_dir).expanduser().resolve()


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="cad-review-tool: LAN 3D CAD Review Studio with 3D Coordinate Pin Annotations"
    )
    ap.add_argument("--config", default=None, help="Path to JSON config file (default: ./config.json if present)")
    ap.add_argument("--root", default=None, help="Root folder containing 3D/CAD projects")
    ap.add_argument("--host", default=None, help="Bind host (default: 0.0.0.0)")
    ap.add_argument("--port", type=int, default=None, help="Bind port (default: 8766)")
    ap.add_argument("--cache-dir", default=None, help="Directory for converted GLB cache")
    ap.add_argument("--cad-bin", default=None, help="Optional path to text-to-cad CLI for STEP/XBF/3MF conversion")
    ap.add_argument("--token", default=None, help="Optional bearer/query auth token for remote access")
    return ap


def load_config(args: argparse.Namespace) -> ServerConfig:
    raw: dict = {
        "host": "0.0.0.0",
        "port": 8766,
        "projects_root": str(Path.cwd()),
        "cache_dir": str(REPO_ROOT / ".cad_cache"),
        "cad_bin": "",
        "auth_token": "",
        "scan_ttl_s": 5.0,
    }

    cfg_path_raw = args.config or os.environ.get("CAD_REVIEW_CONFIG") or ""
    cfg_path = Path(cfg_path_raw).expanduser() if cfg_path_raw else (REPO_ROOT / "config.json")
    if cfg_path.is_file():
        loaded = json.loads(cfg_path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            for path_key in ("projects_root", "cache_dir"):
                if path_key in loaded and loaded[path_key]:
                    p = Path(str(loaded[path_key])).expanduser()
                    if not p.is_absolute():
                        loaded[path_key] = str((cfg_path.parent / p).resolve())
            raw.update(loaded)

    if os.environ.get("CAD_REVIEW_HOST"):
        raw["host"] = os.environ["CAD_REVIEW_HOST"]
    if os.environ.get("CAD_REVIEW_PORT"):
        raw["port"] = int(os.environ["CAD_REVIEW_PORT"])
    if os.environ.get("CAD_REVIEW_PROJECTS_ROOT"):
        raw["projects_root"] = str(Path(os.environ["CAD_REVIEW_PROJECTS_ROOT"]).expanduser().resolve())
    if os.environ.get("CAD_REVIEW_CACHE_DIR"):
        raw["cache_dir"] = str(Path(os.environ["CAD_REVIEW_CACHE_DIR"]).expanduser().resolve())
    if os.environ.get("CAD_REVIEW_CAD_BIN"):
        raw["cad_bin"] = os.environ["CAD_REVIEW_CAD_BIN"]
    if os.environ.get("CAD_REVIEW_AUTH_TOKEN") is not None:
        raw["auth_token"] = os.environ["CAD_REVIEW_AUTH_TOKEN"]

    if args.host is not None:
        raw["host"] = args.host
    if args.port is not None:
        raw["port"] = int(args.port)
    if args.root is not None:
        raw["projects_root"] = str(Path(args.root).expanduser().resolve())
    if args.cache_dir is not None:
        raw["cache_dir"] = str(Path(args.cache_dir).expanduser().resolve())
    if args.cad_bin is not None:
        raw["cad_bin"] = args.cad_bin
    if args.token is not None:
        raw["auth_token"] = args.token

    return ServerConfig(
        host=str(raw["host"]),
        port=int(raw["port"]),
        projects_root=Path(raw["projects_root"]).resolve(),
        cache_dir=Path(raw["cache_dir"]).resolve(),
        cad_bin=discover_cad_bin(str(raw.get("cad_bin", "") or "")),
        auth_token=str(raw.get("auth_token", "") or "").strip(),
        scan_ttl_s=float(raw.get("scan_ttl_s", 5.0)),
    )


_NET_LOCK = threading.Lock()
_NET_CACHE: tuple[float, dict] = (0.0, {})


def get_local_addresses(*, ttl_s: float = 15.0) -> dict:
    """Return local Bonjour hostname and LAN/Tailscale IPs, cached briefly."""
    global _NET_CACHE
    now = time.monotonic()
    with _NET_LOCK:
        ts, cached = _NET_CACHE
        if cached and (now - ts) < ttl_s:
            return cached

    ips: list[dict] = []
    seen: set[str] = set()

    if platform.system() == "Darwin":
        try:
            out = subprocess.check_output(["/sbin/ifconfig"], text=True, stderr=subprocess.DEVNULL, timeout=2)
            cur_if = ""
            for line in out.splitlines():
                if line and not line[0].isspace():
                    cur_if = line.split(":")[0]
                elif "inet " in line and "127.0.0.1" not in line:
                    m = re.search(r"inet\s+(\d+\.\d+\.\d+\.\d+)", line)
                    if m:
                        ip = m.group(1)
                        if ip in seen or ip.startswith("169.254.") or ip.startswith("198.18."):
                            continue
                        seen.add(ip)
                        kind = "tailscale" if ip.startswith("100.") else "lan"
                        ips.append({"interface": cur_if, "ip": ip, "kind": kind})
        except Exception:
            pass
        try:
            local_host = subprocess.check_output(
                ["/usr/sbin/scutil", "--get", "LocalHostName"], text=True, stderr=subprocess.DEVNULL, timeout=2
            ).strip()
        except Exception:
            local_host = socket.gethostname().split(".")[0]
    else:
        local_host = socket.gethostname().split(".")[0]
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
                s.connect(("8.8.8.8", 80))
                ip = s.getsockname()[0]
                if ip and not ip.startswith("127.") and not ip.startswith("169.254."):
                    kind = "tailscale" if ip.startswith("100.") else "lan"
                    ips.append({"interface": "default", "ip": ip, "kind": kind})
        except Exception:
            pass

    result = {"local_hostname": f"{local_host}.local", "addresses": ips}
    with _NET_LOCK:
        _NET_CACHE = (now, result)
    return result
