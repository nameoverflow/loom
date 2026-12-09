#!/usr/bin/env python3
"""Generate `src/ui_assets.sdr` by embedding `ui/build/web/*` and PWA assets."""
import base64
import gzip
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BUILD_DIR = ROOT / "ui" / "build" / "web"
WEB_DIR = ROOT / "ui" / "web"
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
    lines = [f"pub def {name}(): String = {{", "    let b = bytesNew();"]
    for i in range(0, len(text), chunk_size):
        chunk = escape_sidra_str(text[i : i + chunk_size])
        lines.append(f'    let _ = bytesPushStr(b, "{chunk}");')
    lines.append("    bytesToString(b)")
    lines.append("}")
    return "\n".join(lines)


def read_web_asset(name: str) -> Path:
    built = BUILD_DIR / name
    return built if built.exists() else (WEB_DIR / name)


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
        return ({k: base64.b64decode(decoded[k]) for k in items}, f"node-zlib")
    return ({k: b"" for k in items}, "none")


def main() -> None:
    html = (BUILD_DIR / "index.html").read_text(encoding="utf-8")
    host_js = (BUILD_DIR / "host.js").read_text(encoding="utf-8")
    p2p_js = read_web_asset("p2p.js").read_text(encoding="utf-8")
    glue_mjs = (BUILD_DIR / "loom_ui.mjs").read_text(encoding="utf-8")
    manifest_json = read_web_asset("manifest.json").read_text(encoding="utf-8")
    apple_icon_b64 = base64.b64encode(read_web_asset("apple-touch-icon.png").read_bytes()).decode("ascii")
    icon_192_b64 = base64.b64encode(read_web_asset("icon-192.png").read_bytes()).decode("ascii")
    icon_512_b64 = base64.b64encode(read_web_asset("icon-512.png").read_bytes()).decode("ascii")
    wasm_bytes = (BUILD_DIR / "loom_ui.wasm").read_bytes()
    if wasm_bytes[:4] != b"\x00asm":
        raise SystemExit("Invalid WebAssembly magic header in loom_ui.wasm")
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
    etag_hash = hashlib.sha256()
    etag_hash.update(html.encode("utf-8"))
    etag_hash.update(host_js.encode("utf-8"))
    etag_hash.update(p2p_js.encode("utf-8"))
    etag_hash.update(glue_mjs.encode("utf-8"))
    etag_hash.update(wasm_bytes)
    assets_etag = f'"{etag_hash.hexdigest()[:16]}"'

    parts = [
        "// AUTO-GENERATED by scripts/embed_ui.py from ui/build/web/*.",
        "// Do not hand-edit; rebuild ui (`sidra build --target wasm-gc`) and re-run this script.",
        "",
        "use std.bytes.{bytesNew, bytesPushStr, bytesToString}",
        "",
        f'pub def uiAssetsEtag(): String = "{escape_sidra_str(assets_etag)}"',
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
    OUT_FILE.write_text(out_text, encoding="utf-8")
    print(
        f"Generated {OUT_FILE} ({len(out_text)} bytes; "
        f"wasm={len(wasm_bytes)} -> gz={len(wasm_gz)}, br={len(br_map['wasm'])} [{br_backend}]; "
        f"host.js={len(host_js.encode('utf-8'))} -> gz={len(host_js_gz)}, br={len(br_map['host_js'])})"
    )


if __name__ == "__main__":
    main()
