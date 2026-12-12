#!/usr/bin/env python3
"""
Universal LightSNS v3 `.lsmod` packager (supports both Rust-Wasm and pure-JS modules).
Copy to `scripts/pack.py` in any LightSNS module repository.
"""

import hashlib
import io
import json
import struct
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INCLUDE_DIRS = ["backend", "frontend", "catalog", "i18n", "settings"]


def collect_files(meta: dict) -> list[Path]:
    manifest = ROOT / "manifest.json"
    component_rel = (meta.get("runtime") or {}).get("component")
    if component_rel:
        wasm = ROOT / component_rel
        if not wasm.is_file():
            sys.exit(f"Error: {component_rel} not found (compile Wasm before packing)")

    files = [manifest]
    for d in INCLUDE_DIRS:
        base = ROOT / d
        if not base.is_dir():
            continue
        for p in base.rglob("*"):
            if p.is_dir():
                continue
            rel = p.relative_to(ROOT).as_posix()
            if rel.startswith("catalog/demo/") or p.name == ".DS_Store":
                continue
            files.append(p)

    files.sort(key=lambda p: p.relative_to(ROOT).as_posix())
    return files


def build_tar_bytes(files: list[Path]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for p in files:
            rel = p.relative_to(ROOT).as_posix()
            data = p.read_bytes()
            ti = tarfile.TarInfo(name=rel)
            ti.size = len(data)
            ti.mtime = 1700000000
            ti.mode = 0o644
            ti.uid = 0
            ti.gid = 0
            ti.uname = ""
            ti.gname = ""
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()


def compress_zstd(raw_tar: bytes) -> bytes:
    zstd_bin = None
    for candidate in ["zstd", "/opt/homebrew/bin/zstd", "/usr/local/bin/zstd"]:
        try:
            subprocess.run(
                [candidate, "--version"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            zstd_bin = candidate
            break
        except Exception:
            continue
    if not zstd_bin:
        sys.exit("Error: `zstd` CLI not found. Install zstd first.")

    proc = subprocess.run(
        [zstd_bin, "-19", "-q", "-c"],
        input=raw_tar,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )
    return proc.stdout


def main() -> None:
    manifest_path = ROOT / "manifest.json"
    if not manifest_path.is_file():
        sys.exit("Error: manifest.json not found")

    meta = json.loads(manifest_path.read_text(encoding="utf-8"))
    mod_id = meta["module"]["id"]
    version = meta["module"]["version"]

    files = collect_files(meta)
    raw_tar = build_tar_bytes(files)
    compressed = compress_zstd(raw_tar)
    digest = hashlib.sha256(compressed).digest()

    header = (
        b"LSMOD3\x00\x00"
        + struct.pack(">H", 3)
        + b"\x00\x00"
        + struct.pack(">Q", len(compressed))
        + digest
    )
    assert len(header) == 52

    out_path = ROOT / f"{mod_id}-{version}.lsmod"
    out_path.write_bytes(header + compressed)
    print(f"Packed {len(files)} files -> {out_path.name} ({out_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
