#!/usr/bin/env python3
"""Generate `src/ui_assets.sdr` by embedding `ui/build/web/*` and PWA assets."""
from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD_DIR = ROOT / "ui" / "build" / "web"
WEB_DIR = ROOT / "ui" / "web"
LOCK_FILE = ROOT / "ui" / "sidra.lock"
OUT_FILE = ROOT / "src" / "ui_assets.sdr"


def escape_sidra_str(s: str) -> str:
    out = []
    for ch in s:
        if ch == "\\":
            out.append("\\\\")
        elif ch == '"':
            out.append('\\"')
        elif ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            out.append(ch)
    return "".join(out)


def emit_str_fn(name: str, text: str, chunk_size: int = 2048) -> str:
    if not text:
        return f'pub def {name}(): String = ""'
    lines = [f"pub def {name}(): String = {{", "    let b = bytesNew();"]
    for i in range(0, len(text), chunk_size):
        chunk = escape_sidra_str(text[i : i + chunk_size])
        lines.append(f'    let _ = bytesPushStr(b, "{chunk}");')
    lines.append("    bytesToString(b)")
    lines.append("}")
    return "\n".join(lines)


def write_atomic(target: Path, content: str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".ui_assets.", dir=str(target.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(content)
        os.replace(tmp_path, target)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def write_stub() -> None:
    """Emit a fast `src/ui_assets.sdr` using checked-in `ui/web/*` shell assets for backend-only checks/tests."""
    stub_manifest = '{"version":"stub","shell":"stub"}'
    html = (WEB_DIR / "index.html").read_text(encoding="utf-8")
    html = html.replace('name="loom-mode" content="standalone"', 'name="loom-mode" content="embedded"')
    marker = """<meta name="loom-ui" content='{}' />"""
    if marker in html:
        html = html.replace(marker, marker.replace("{}", stub_manifest))
    js_bridge = (WEB_DIR / "js_bridge.mjs").read_text(encoding="utf-8")
    pair_mjs = (WEB_DIR / "pair.mjs").read_text(encoding="utf-8")
    nodes_mjs = (WEB_DIR / "nodes.mjs").read_text(encoding="utf-8")
    p2p_js = (WEB_DIR / "p2p.js").read_text(encoding="utf-8")
    manifest_json = (WEB_DIR / "manifest.json").read_text(encoding="utf-8")
    apple_icon_b64 = base64.b64encode((WEB_DIR / "apple-touch-icon.png").read_bytes()).decode("ascii")
    icon_192_b64 = base64.b64encode((WEB_DIR / "icon-192.png").read_bytes()).decode("ascii")
    icon_512_b64 = base64.b64encode((WEB_DIR / "icon-512.png").read_bytes()).decode("ascii")
    parts = [
        "// AUTO-GENERATED STUB by scripts/embed_ui.py --stub.",
        "// Run `python3 scripts/embed_ui.py --build` before building a shippable binary.",
        "",
        "use std.bytes.{bytesNew, bytesPushStr, bytesToString}",
        "",
        'pub def uiAssetsEtag(): String = "\\"stub\\""',
        "",
        emit_str_fn("uiVersionJson", stub_manifest),
        "",
        emit_str_fn("uiIndexHtml", html, chunk_size=1024),
        "",
        emit_str_fn("uiIndexHtmlGzipBase64", ""),
        "",
        emit_str_fn("uiIndexHtmlBrotliBase64", ""),
        "",
        emit_str_fn("uiHostJs", ""),
        "",
        emit_str_fn("uiHostJsGzipBase64", ""),
        "",
        emit_str_fn("uiHostJsBrotliBase64", ""),
        "",
        emit_str_fn("uiJsBridgeMjs", js_bridge),
        emit_str_fn("uiPairMjs", pair_mjs),
        emit_str_fn("uiNodesMjs", nodes_mjs),
        "",
        emit_str_fn("uiP2pJs", p2p_js, chunk_size=2048),
        "",
        emit_str_fn("uiP2pJsGzipBase64", ""),
        "",
        emit_str_fn("uiP2pJsBrotliBase64", ""),
        "",
        emit_str_fn("uiGlueMjs", ""),
        "",
        emit_str_fn("uiGlueMjsGzipBase64", ""),
        "",
        emit_str_fn("uiGlueMjsBrotliBase64", ""),
        "",
        emit_str_fn("uiManifestJson", manifest_json, chunk_size=1024),
        "",
        emit_str_fn("uiAppleTouchIconBase64", apple_icon_b64, chunk_size=2048),
        "",
        emit_str_fn("uiIcon192Base64", icon_192_b64, chunk_size=2048),
        "",
        emit_str_fn("uiIcon512Base64", icon_512_b64, chunk_size=2048),
        "",
        emit_str_fn("uiWasmBase64", ""),
        "",
        emit_str_fn("uiWasmGzipBase64", ""),
        "",
        emit_str_fn("uiWasmBrotliBase64", ""),
        "",
    ]
    out_text = "\n".join(parts)
    write_atomic(OUT_FILE, out_text)
    print(f"Generated stub {OUT_FILE} ({len(out_text)} bytes)")


def resolve_carafe_js() -> Path:
    env_override = os.environ.get("CARAFE_JS")
    if env_override:
        p = Path(env_override)
        if not p.is_file():
            raise SystemExit(f"CARAFE_JS does not exist: {p}")
        return p

    sibling = ROOT.parent / "carafe" / "host" / "web" / "carafe.js"
    if sibling.is_file():
        return sibling

    sidra_home = Path(os.environ.get("SIDRA_HOME") or (Path.home() / ".sidra"))
    pkg_cache = sidra_home / "cache" / "p"
    if LOCK_FILE.is_file() and pkg_cache.is_dir():
        lock_text = LOCK_FILE.read_text(encoding="utf-8")
        m = re.search(
            r'\[\[pkg\]\][\s\S]*?name\s*=\s*"carafe"[\s\S]*?sha256\s*=\s*"([0-9a-f]{12,64})"',
            lock_text,
        )
        if m:
            sha12 = m.group(1)[:12]
            for cand in sorted(pkg_cache.glob(f"carafe-*-{sha12}/host/web/carafe.js")):
                if cand.is_file():
                    return cand

    if pkg_cache.is_dir():
        cands = sorted(pkg_cache.glob("carafe-*/host/web/carafe.js"), key=lambda p: p.stat().st_mtime, reverse=True)
        for cand in cands:
            if cand.is_file():
                return cand

    raise SystemExit(
        "Could not locate carafe.js. Run `(cd ui && sidra fetch)` first or set CARAFE_JS=/path/to/carafe.js."
    )


def publish_shell(build: bool) -> tuple[str, str]:
    """Publish complete files, with the manifest last as the commit point."""
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BUILD_DIR.parent) as tmp:
        stage = Path(tmp)
        if build:
            subprocess.run([
                os.environ.get("SIDRA_BIN") or "sidra", "build", "--target", "wasm-gc",
                "-o", str(stage / "loom_ui.wasm"),
            ], cwd=WEB_DIR.parent, check=True)
        else:
            for name in ("loom_ui.mjs", "loom_ui.wasm"):
                shutil.copyfile(BUILD_DIR / name, stage / name)
        with (stage / "loom_ui.wasm").open("rb") as wasm:
            if wasm.read(4) != b"\x00asm":
                raise SystemExit("Invalid WebAssembly magic header in loom_ui.wasm")

        host = resolve_carafe_js() if build else (BUILD_DIR / "host.js")
        if "opts?.fetchImpl" not in host.read_text(encoding="utf-8"):
            raise SystemExit(f"Update Carafe first ({host}): mount IO hooks required")
        shutil.copyfile(host, stage / "host.js")
        files = ["index.html", "js_bridge.mjs", "nodes.mjs", "pair.mjs", "p2p.js", "manifest.json", "apple-touch-icon.png", "icon-192.png", "icon-512.png"]
        for name in files:
            shutil.copyfile(WEB_DIR / name, stage / name)

        # Hash the unstamped template to avoid a self-referential version.
        digest = hashlib.sha256()
        files.append("host.js")
        for name in files:
            digest.update(hashlib.sha256((stage / name).read_bytes()).digest())
        shell = digest.hexdigest()[:24]
        for name in ("loom_ui.mjs", "loom_ui.wasm"):
            digest.update(hashlib.sha256((stage / name).read_bytes()).digest())
            files.append(name)
        version = digest.hexdigest()[:24]
        manifest = json.dumps({"version": version, "shell": shell}, separators=(",", ":"))
        index = stage / "index.html"
        template = index.read_text(encoding="utf-8")
        marker = """<meta name="loom-ui" content='{}' />"""
        if template.count(marker) != 1:
            raise SystemExit("Expected exactly one empty loom-ui meta tag in ui/web/index.html")
        index.write_text(template.replace(marker, marker.replace("{}", manifest)), encoding="utf-8")
        (stage / "ui-version.json").write_text(manifest, encoding="utf-8")
        for name in [*files[1:], "index.html", "ui-version.json"]:
            (stage / name).replace(BUILD_DIR / name)
        return version, manifest


def find_node_bin() -> str | None:
    found = shutil.which("node")
    if found:
        return found
    nvm_dir = Path.home() / ".nvm" / "versions" / "node"
    if nvm_dir.is_dir():
        for p in sorted(nvm_dir.glob("*/bin/node"), reverse=True):
            if p.is_file():
                return str(p)
    return None


def compress_brotli_map(items: dict[str, bytes]) -> tuple[dict[str, bytes], str]:
    try:
        import brotli  # type: ignore
        return ({k: brotli.compress(v, quality=11) for k, v in items.items()}, "python-brotli")
    except Exception:
        pass
    try:
        import brotlicffi  # type: ignore
        return ({k: brotlicffi.compress(v, quality=11) for k, v in items.items()}, "python-brotlicffi")
    except Exception:
        pass
    brotli_cli = shutil.which("brotli")
    if brotli_cli:
        out: dict[str, bytes] = {}
        for k, v in items.items():
            res = subprocess.run([brotli_cli, "-q", "11", "-c"], input=v, capture_output=True, check=True)
            out[k] = res.stdout
        return (out, "brotli-cli")
    node_bin = find_node_bin()
    if node_bin:
        payload = json.dumps({k: base64.b64encode(v).decode("ascii") for k, v in items.items()})
        js = (
            "const fs = require('fs'), zlib = require('zlib');"
            "const inp = JSON.parse(fs.readFileSync(0, 'utf8'));"
            "const out = {};"
            "for (const [k, b64] of Object.entries(inp)) {"
            "  const raw = Buffer.from(b64, 'base64');"
            "  const br = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });"
            "  out[k] = br.toString('base64');"
            "}"
            "process.stdout.write(JSON.stringify(out));"
        )
        res = subprocess.run([node_bin, "-e", js], input=payload.encode("utf-8"), capture_output=True, check=True)
        decoded = json.loads(res.stdout.decode("utf-8"))
        return ({k: base64.b64decode(decoded[k]) for k in items}, "node-zlib")
    return ({k: b"" for k in items}, "none")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--build", action="store_true", help="compile WasmGC and sync Carafe host")
    parser.add_argument("--shell-only", action="store_true", help="skip Sidra embedding for dev/CF")
    parser.add_argument("--stub", action="store_true", help="generate minimal stub src/ui_assets.sdr for backend-only checks/tests")
    args = parser.parse_args()
    if args.stub:
        if args.build or args.shell_only:
            raise SystemExit("--stub cannot be combined with --build or --shell-only")
        write_stub()
        return
    version, manifest = publish_shell(args.build)
    print(f"Published WebUI {version} in {BUILD_DIR}")
    if args.shell_only:
        return
    html = (BUILD_DIR / "index.html").read_text(encoding="utf-8")
    # Both delivery modes use exactly the same manifest. Only the node's
    # embedded document grants permission to bootstrap its own origin.
    html = html.replace('name="loom-mode" content="standalone"', 'name="loom-mode" content="embedded"')
    nodes = (BUILD_DIR / "nodes.mjs").read_text(encoding="utf-8")
    host_js = (BUILD_DIR / "host.js").read_text(encoding="utf-8")
    p2p_js = (BUILD_DIR / "p2p.js").read_text(encoding="utf-8")
    glue_mjs = (BUILD_DIR / "loom_ui.mjs").read_text(encoding="utf-8")
    manifest_json = (BUILD_DIR / "manifest.json").read_text(encoding="utf-8")
    apple_icon_b64 = base64.b64encode((BUILD_DIR / "apple-touch-icon.png").read_bytes()).decode("ascii")
    icon_192_b64 = base64.b64encode((BUILD_DIR / "icon-192.png").read_bytes()).decode("ascii")
    icon_512_b64 = base64.b64encode((BUILD_DIR / "icon-512.png").read_bytes()).decode("ascii")
    wasm_bytes = (BUILD_DIR / "loom_ui.wasm").read_bytes()
    wasm_b64 = base64.b64encode(wasm_bytes).decode("ascii")
    html_gz = gzip.compress(html.encode("utf-8"), compresslevel=9, mtime=0)
    host_js_gz = gzip.compress(host_js.encode("utf-8"), compresslevel=9, mtime=0)
    p2p_js_gz = gzip.compress(p2p_js.encode("utf-8"), compresslevel=9, mtime=0)
    glue_mjs_gz = gzip.compress(glue_mjs.encode("utf-8"), compresslevel=9, mtime=0)
    wasm_gz = gzip.compress(wasm_bytes, compresslevel=9, mtime=0)
    br_map, br_backend = compress_brotli_map({
        "html": html.encode("utf-8"),
        "host_js": host_js.encode("utf-8"),
        "p2p_js": p2p_js.encode("utf-8"),
        "glue_mjs": glue_mjs.encode("utf-8"),
        "wasm": wasm_bytes,
    })
    html_gz_b64 = base64.b64encode(html_gz).decode("ascii")
    host_js_gz_b64 = base64.b64encode(host_js_gz).decode("ascii")
    p2p_js_gz_b64 = base64.b64encode(p2p_js_gz).decode("ascii")
    glue_mjs_gz_b64 = base64.b64encode(glue_mjs_gz).decode("ascii")
    wasm_gz_b64 = base64.b64encode(wasm_gz).decode("ascii")
    html_br_b64 = base64.b64encode(br_map["html"]).decode("ascii")
    host_js_br_b64 = base64.b64encode(br_map["host_js"]).decode("ascii")
    p2p_js_br_b64 = base64.b64encode(br_map["p2p_js"]).decode("ascii")
    glue_mjs_br_b64 = base64.b64encode(br_map["glue_mjs"]).decode("ascii")
    wasm_br_b64 = base64.b64encode(br_map["wasm"]).decode("ascii")
    assets_etag = f'"{version}"'

    parts = [
        "// AUTO-GENERATED by scripts/embed_ui.py from ui/build/web/*.",
        "// Do not hand-edit; rebuild ui (`sidra build --target wasm-gc`) and re-run this script.",
        "",
        "use std.bytes.{bytesNew, bytesPushStr, bytesToString}",
        "",
        f'pub def uiAssetsEtag(): String = "{escape_sidra_str(assets_etag)}"',
        "",
        emit_str_fn("uiVersionJson", manifest),
        "",
        emit_str_fn("uiIndexHtml", html, chunk_size=1024),
        "",
        emit_str_fn("uiIndexHtmlGzipBase64", html_gz_b64, chunk_size=2048),
        "",
        emit_str_fn("uiIndexHtmlBrotliBase64", html_br_b64, chunk_size=2048),
        "",
        emit_str_fn("uiHostJs", host_js, chunk_size=2048),
        "",
        emit_str_fn("uiHostJsGzipBase64", host_js_gz_b64, chunk_size=2048),
        "",
        emit_str_fn("uiHostJsBrotliBase64", host_js_br_b64, chunk_size=2048),
        "",
        emit_str_fn("uiJsBridgeMjs", (BUILD_DIR / "js_bridge.mjs").read_text(encoding="utf-8")),
        emit_str_fn("uiPairMjs", (BUILD_DIR / "pair.mjs").read_text(encoding="utf-8")),
        emit_str_fn("uiNodesMjs", nodes),
        "",
        emit_str_fn("uiP2pJs", p2p_js, chunk_size=2048),
        "",
        emit_str_fn("uiP2pJsGzipBase64", p2p_js_gz_b64, chunk_size=2048),
        "",
        emit_str_fn("uiP2pJsBrotliBase64", p2p_js_br_b64, chunk_size=2048),
        "",
        emit_str_fn("uiGlueMjs", glue_mjs, chunk_size=2048),
        "",
        emit_str_fn("uiGlueMjsGzipBase64", glue_mjs_gz_b64, chunk_size=2048),
        "",
        emit_str_fn("uiGlueMjsBrotliBase64", glue_mjs_br_b64, chunk_size=2048),
        "",
        emit_str_fn("uiManifestJson", manifest_json, chunk_size=1024),
        "",
        emit_str_fn("uiAppleTouchIconBase64", apple_icon_b64, chunk_size=2048),
        "",
        emit_str_fn("uiIcon192Base64", icon_192_b64, chunk_size=2048),
        "",
        emit_str_fn("uiIcon512Base64", icon_512_b64, chunk_size=2048),
        "",
        emit_str_fn("uiWasmBase64", wasm_b64, chunk_size=4096),
        "",
        emit_str_fn("uiWasmGzipBase64", wasm_gz_b64, chunk_size=4096),
        "",
        emit_str_fn("uiWasmBrotliBase64", wasm_br_b64, chunk_size=4096),
        "",
    ]
    out_text = "\n".join(parts)
    write_atomic(OUT_FILE, out_text)
    print(
        f"Generated {OUT_FILE} ({len(out_text)} bytes; "
        f"wasm={len(wasm_bytes)} -> gz={len(wasm_gz)}, br={len(br_map['wasm'])} [{br_backend}]; "
        f"host.js={len(host_js.encode('utf-8'))} -> gz={len(host_js_gz)}, br={len(br_map['host_js'])})"
    )


if __name__ == "__main__":
    main()
