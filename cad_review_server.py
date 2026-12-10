#!/usr/bin/env python3
"""CLI entrypoint for cad-review-tool — LAN 3D CAD Review Studio with 3D Coordinate Pin Annotations."""
from __future__ import annotations

import sys

from server.app import create_server
from server.config import build_arg_parser, get_local_addresses, load_config


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    config = load_config(args)

    if not config.projects_root.is_dir():
        print(f"Error: projects root does not exist: {config.projects_root}", file=sys.stderr)
        return 1

    httpd, app = create_server(config)
    net = get_local_addresses()
    port = httpd.server_address[1]

    print(f"cad-review-tool listening on http://{config.host}:{port}")
    print(f"  Projects root : {config.projects_root}")
    print(f"  STEP->GLB CLI : {app.converter.cad_bin or '(not found — GLB/STL direct view only)'}")
    print(f"  Local         : http://127.0.0.1:{port}")
    print(f"  Bonjour (LAN) : http://{net['local_hostname']}:{port}")
    for addr in net["addresses"]:
        print(f"  {addr['kind'].upper():13s} : http://{addr['ip']}:{port} ({addr['interface']})")

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down cad-review-tool...")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
