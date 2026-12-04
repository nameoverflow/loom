#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = [
#   "python-docx>=1.1.2",
#   "openpyxl>=3.1.5",
#   "xlrd>=2.0.1",
#   "python-calamine>=0.3.1",
#   "lxml>=5.3.0",
#   "olefile>=0.47",
#   "pypdfium2>=4.30.0",
#   "Pillow>=10.4.0",
# ]
# ///
"""
Loom Office Document Toolkit (`office_doc.py`)
Supports: .docx, .xlsx, .doc, .xls, .wps, .et, .dps, .rtf, .odt, .ods, .csv, .pdf

Subcommands:
  doctor       Check installed engines & Python packages
  inspect      Fast structural overview of any Office/WPS document
  read         Structured content extraction (paragraphs, tables, sheets, formulas, comments, revisions)
  convert      Normalize/convert between formats (e.g. .doc/.wps -> .docx/.pdf, .xls/.et -> .xlsx)
  docx-edit    Style-preserving in-place OOXML edit (replace, table edit, track changes, comments)
  docx-create  Create a clean Chinese/English .docx from JSON spec
  xlsx-edit    Style-preserving in-place Excel edit + formula audit (+ optional LibreOffice recalc)
  xlsx-create  Create a structured multi-sheet .xlsx from JSON spec
  render       Render document pages to PNG via LibreOffice + pypdfium2 for visual QA
"""

from __future__ import annotations

import argparse
import copy
import csv
import datetime as dt
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path
from typing import Any

from lxml import etree

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
XML_NS = "http://www.w3.org/XML/1998/namespace"

EXCEL_ERRORS = ("#REF!", "#DIV/0!", "#VALUE!", "#NAME?", "#N/A", "#NUM!", "#NULL!")


def w_tag(local: str) -> str:
    return f"{{{W_NS}}}{local}"


def find_soffice() -> str | None:
    candidates = [
        shutil.which("soffice"),
        shutil.which("libreoffice"),
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        "/opt/homebrew/bin/soffice",
        "/usr/local/bin/soffice",
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return str(c)
    return None


def find_textutil() -> str | None:
    p = shutil.which("textutil") or "/usr/bin/textutil"
    return p if Path(p).is_file() else None


def detect_container(path: Path) -> str:
    try:
        head = path.read_bytes()[:16]
    except Exception:
        return "unreadable"
    if head.startswith(b"PK\x03\x04") or head.startswith(b"PK\x05\x06"):
        try:
            with zipfile.ZipFile(path, "r") as zf:
                names = set(zf.namelist())
                if "word/document.xml" in names:
                    return "ooxml-docx"
                if "xl/workbook.xml" in names:
                    return "ooxml-xlsx"
                if "ppt/presentation.xml" in names:
                    return "ooxml-pptx"
                if "content.xml" in names:
                    return "odf-zip"
                return "zip"
        except Exception:
            return "zip-corrupt"
    if head.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"):
        return "ole2-cfb"
    if head.startswith(b"{\\rtf"):
        return "rtf"
    if head.startswith(b"%PDF-"):
        return "pdf"
    return "text-or-unknown"


def run_soffice_convert(src: Path, target_ext: str, out_dir: Path, timeout: int = 120) -> Path:
    soffice = find_soffice()
    if not soffice:
        raise RuntimeError(
            "LibreOffice (`soffice`) is not installed. Install it via `brew install --cask libreoffice` "
            "to enable full conversion/rendering for .doc/.xls/.wps/.et and PDF visual QA."
        )
    out_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="loom_lo_profile_") as prof_dir:
        prof_url = Path(prof_dir).resolve().as_uri()
        cmd = [
            soffice,
            f"-env:UserInstallation={prof_url}",
            "--headless",
            "--nologo",
            "--nodefault",
            "--nofirststartwizard",
            "--convert-to",
            target_ext,
            "--outdir",
            str(out_dir),
            str(src),
        ]
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        if proc.returncode != 0:
            raise RuntimeError(f"soffice convert failed (rc={proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}")
    expected = out_dir / f"{src.stem}.{target_ext.split(':')[0]}"
    if expected.is_file():
        return expected
    matches = list(out_dir.glob(f"*.{target_ext.split(':')[0]}"))
    if matches:
        return matches[0]
    raise RuntimeError(f"soffice did not produce .{target_ext} output for {src.name}")


def run_textutil_convert(src: Path, target_fmt: str, dst: Path, timeout: int = 60) -> Path:
    tu = find_textutil()
    if not tu:
        raise RuntimeError("macOS `textutil` not available")
    dst.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [tu, "-convert", target_fmt, str(src), "-output", str(dst)],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0 or not dst.is_file():
        raise RuntimeError(f"textutil convert failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return dst


def extract_ole2_fallback_text(path: Path) -> str:
    """Best-effort text fallback from OLE2 binary (.doc/.wps) when LibreOffice is absent."""
    import olefile

    if not olefile.isOleFile(str(path)):
        raw = path.read_bytes()
        for enc in ("utf-8", "gb18030", "utf-16le", "latin-1"):
            try:
                return raw.decode(enc)
            except Exception:
                continue
        return ""

    chunks: list[str] = []
    with olefile.OleFileIO(str(path)) as ole:
        streams = ["/".join(s) for s in ole.listdir()]
        # Prefer WordDocument or Content streams
        preferred = [s for s in streams if any(k in s.lower() for k in ("worddocument", "content", "text", "wps"))]
        targets = preferred or streams
        for sname in targets:
            try:
                data = ole.openstream(sname.split("/")).read()
            except Exception:
                continue
            # Extract readable UTF-16LE runs (common in Word/WPS OLE2 streams)
            runs16 = re.findall(rb"(?:[\x20-\x7e\x09\x0a\x0d]\x00|[\x00-\xff][\x4e-\x9f\x30-\x30\xff]){6,}", data)
            for r in runs16:
                try:
                    t = r.decode("utf-16le", errors="ignore").strip()
                    if len(t) >= 4:
                        chunks.append(t)
                except Exception:
                    pass
    deduped: list[str] = []
    seen: set[str] = set()
    for c in chunks:
        if c not in seen:
            seen.add(c)
            deduped.append(c)
    return "\n".join(deduped)


def normalize_to_docx(src: Path, work_dir: Path) -> tuple[Path, str]:
    """Return (docx_path, engine_used) for .docx/.doc/.wps/.rtf/.odt."""
    container = detect_container(src)
    ext = src.suffix.lower()
    if container == "ooxml-docx":
        return src, "native-ooxml"
    # Prefer LibreOffice for full fidelity (.doc, .wps, .odt, .rtf)
    if find_soffice():
        converted = run_soffice_convert(src, "docx", work_dir)
        return converted, "libreoffice"
    # macOS textutil fallback for .doc / .rtf / .odt
    if ext in (".doc", ".rtf", ".odt", ".html", ".htm") and find_textutil():
        dst = work_dir / f"{src.stem}.docx"
        converted = run_textutil_convert(src, "docx", dst)
        return converted, "textutil"
    raise RuntimeError(
        f"Cannot convert {src.name} ({container}) to .docx without LibreOffice. "
        "Install LibreOffice (`brew install --cask libreoffice`) for .wps/.doc support."
    )


def convert_xls_via_python(src: Path, dst: Path) -> Path:
    """Fallback .xls -> .xlsx conversion using python-calamine / xlrd + openpyxl (no LibreOffice needed)."""
    import openpyxl

    wb_out = openpyxl.Workbook()
    wb_out.remove(wb_out.active)

    used_calamine = False
    try:
        from python_calamine import CalamineWorkbook

        cb = CalamineWorkbook.from_path(str(src))
        for name in cb.sheet_names:
            ws = wb_out.create_sheet(title=name[:31])
            rows = cb.get_sheet_by_name(name).to_python()
            for r in rows:
                ws.append(list(r))
        used_calamine = True
    except Exception:
        pass

    if not used_calamine:
        import xlrd

        book = xlrd.open_workbook(str(src))
        for sheet in book.sheets():
            ws = wb_out.create_sheet(title=sheet.name[:31])
            for rx in range(sheet.nrows):
                ws.append([sheet.cell_value(rx, cx) for cx in range(sheet.ncols)])

    dst.parent.mkdir(parents=True, exist_ok=True)
    wb_out.save(str(dst))
    return dst


def normalize_to_xlsx(src: Path, work_dir: Path) -> tuple[Path, str]:
    """Return (xlsx_path, engine_used) for .xlsx/.xls/.xlsb/.ods/.et/.csv."""
    container = detect_container(src)
    ext = src.suffix.lower()
    if container == "ooxml-xlsx":
        return src, "native-ooxml"
    if ext == ".csv":
        import openpyxl

        dst = work_dir / f"{src.stem}.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.title = "Sheet1"
        raw = src.read_bytes()
        text = None
        for enc in ("utf-8-sig", "utf-8", "gb18030", "latin-1"):
            try:
                text = raw.decode(enc)
                break
            except Exception:
                continue
        reader = csv.reader(io.StringIO(text or ""))
        for row in reader:
            ws.append(row)
        wb.save(str(dst))
        return dst, "csv-openpyxl"
    if find_soffice():
        converted = run_soffice_convert(src, "xlsx", work_dir)
        return converted, "libreoffice"
    if ext in (".xls", ".xlsb", ".ods"):
        dst = work_dir / f"{src.stem}.xlsx"
        return convert_xls_via_python(src, dst), "calamine-openpyxl"
    raise RuntimeError(
        f"Cannot convert {src.name} ({container}) to .xlsx without LibreOffice. "
        "Install LibreOffice (`brew install --cask libreoffice`) for .et/.xls conversion."
    )


# ---------------------------------------------------------------------------
# OOXML / DOCX Inspect & Read Helpers
# ---------------------------------------------------------------------------


def parse_docx_xml_extras(docx_path: Path) -> dict[str, Any]:
    """Extract comments, tracked changes (w:ins / w:del), headers/footers directly from OOXML."""
    comments: list[dict[str, Any]] = []
    revisions: list[dict[str, Any]] = []
    headers: list[str] = []
    footers: list[str] = []

    with zipfile.ZipFile(docx_path, "r") as zf:
        names = set(zf.namelist())
        if "word/comments.xml" in names:
            root = etree.fromstring(zf.read("word/comments.xml"))
            for c in root.findall(f".//{w_tag('comment')}"):
                cid = c.get(w_tag("id"), "")
                author = c.get(w_tag("author"), "")
                date = c.get(w_tag("date"), "")
                txt = "".join(t.text or "" for t in c.findall(f".//{w_tag('t')}"))
                comments.append({"id": cid, "author": author, "date": date, "text": txt})

        if "word/document.xml" in names:
            doc_root = etree.fromstring(zf.read("word/document.xml"))
            for ins in doc_root.findall(f".//{w_tag('ins')}"):
                txt = "".join(t.text or "" for t in ins.findall(f".//{w_tag('t')}"))
                if txt:
                    revisions.append(
                        {
                            "type": "insert",
                            "author": ins.get(w_tag("author"), ""),
                            "date": ins.get(w_tag("date"), ""),
                            "text": txt,
                        }
                    )
            for dl in doc_root.findall(f".//{w_tag('del')}"):
                txt = "".join(t.text or "" for t in dl.findall(f".//{w_tag('delText')}"))
                if txt:
                    revisions.append(
                        {
                            "type": "delete",
                            "author": dl.get(w_tag("author"), ""),
                            "date": dl.get(w_tag("date"), ""),
                            "text": txt,
                        }
                    )

        for n in sorted(names):
            if n.startswith("word/header") and n.endswith(".xml"):
                r = etree.fromstring(zf.read(n))
                t = " ".join(x.text for x in r.findall(f".//{w_tag('t')}") if x.text)
                if t.strip():
                    headers.append(t.strip())
            elif n.startswith("word/footer") and n.endswith(".xml"):
                r = etree.fromstring(zf.read(n))
                t = " ".join(x.text for x in r.findall(f".//{w_tag('t')}") if x.text)
                if t.strip():
                    footers.append(t.strip())

    return {
        "comments": comments,
        "revisions": revisions,
        "headers": headers,
        "footers": footers,
    }


def inspect_docx_file(docx_path: Path, orig_path: Path, engine: str) -> dict[str, Any]:
    import docx

    d = docx.Document(str(docx_path))
    paras = [p.text for p in d.paragraphs]
    non_empty = [(i, p.style.name if p.style else "", p.text) for i, p in enumerate(d.paragraphs) if p.text.strip()]
    headings = [
        {"index": i, "style": st, "text": txt[:120]}
        for i, st, txt in non_empty
        if "heading" in st.lower() or "标题" in st or st.lower().startswith("title")
    ]
    tables_info = []
    for ti, tbl in enumerate(d.tables):
        rows = len(tbl.rows)
        cols = len(tbl.columns) if rows > 0 else 0
        first_row = [c.text.strip().replace("\n", " ")[:40] for c in tbl.rows[0].cells] if rows > 0 else []
        tables_info.append({"index": ti, "rows": rows, "cols": cols, "header_preview": first_row[:8]})
    extras = parse_docx_xml_extras(docx_path)
    return {
        "file": str(orig_path),
        "kind": "word",
        "extension": orig_path.suffix.lower(),
        "container": detect_container(orig_path),
        "engine": engine,
        "size_bytes": orig_path.stat().st_size,
        "paragraph_count": len(paras),
        "non_empty_paragraphs": len(non_empty),
        "table_count": len(d.tables),
        "headings": headings[:30],
        "tables": tables_info[:20],
        "comment_count": len(extras["comments"]),
        "revision_count": len(extras["revisions"]),
        "headers": extras["headers"],
        "footers": extras["footers"],
        "preview": [{"index": i, "style": st, "text": txt[:200]} for i, st, txt in non_empty[:12]],
    }


def read_docx_file(
    docx_path: Path,
    orig_path: Path,
    engine: str,
    para_range: tuple[int, int] | None,
    include_tables: bool,
    include_comments: bool,
    include_revisions: bool,
) -> dict[str, Any]:
    import docx

    d = docx.Document(str(docx_path))
    start_p, end_p = para_range if para_range else (0, len(d.paragraphs) - 1)
    start_p = max(0, start_p)
    end_p = min(len(d.paragraphs) - 1, end_p)

    paragraphs = []
    for i in range(start_p, end_p + 1):
        p = d.paragraphs[i]
        if p.text.strip():
            paragraphs.append({"index": i, "style": p.style.name if p.style else "", "text": p.text})

    tables = []
    if include_tables:
        for ti, tbl in enumerate(d.tables):
            rows_data = []
            for r in tbl.rows:
                rows_data.append([c.text.strip() for c in r.cells])
            tables.append({"index": ti, "rows": rows_data})

    extras = parse_docx_xml_extras(docx_path)
    res: dict[str, Any] = {
        "file": str(orig_path),
        "kind": "word",
        "engine": engine,
        "total_paragraphs": len(d.paragraphs),
        "paragraphs": paragraphs,
        "tables": tables,
    }
    if include_comments:
        res["comments"] = extras["comments"]
    if include_revisions:
        res["revisions"] = extras["revisions"]
    if extras["headers"]:
        res["headers"] = extras["headers"]
    if extras["footers"]:
        res["footers"] = extras["footers"]
    return res


# ---------------------------------------------------------------------------
# Spreadsheet (XLSX / XLS / ET / ODS / CSV) Inspect & Read Helpers
# ---------------------------------------------------------------------------


def cell_has_excel_error(val: Any) -> bool:
    return isinstance(val, str) and any(val.strip().startswith(err) for err in EXCEL_ERRORS)


def audit_xlsx_workbook(xlsx_path: Path) -> dict[str, Any]:
    import openpyxl

    wb_f = openpyxl.load_workbook(str(xlsx_path), data_only=False)
    wb_v = openpyxl.load_workbook(str(xlsx_path), data_only=True)
    formula_count = 0
    errors: list[dict[str, str]] = []
    sheets_summary: list[dict[str, Any]] = []

    for name in wb_f.sheetnames:
        ws_f = wb_f[name]
        ws_v = wb_v[name]
        s_formulas = 0
        s_errors = 0
        max_r = ws_f.max_row or 0
        max_c = ws_f.max_column or 0
        preview_rows: list[list[Any]] = []
        for r_idx in range(1, max_r + 1):
            row_vals = []
            for c_idx in range(1, max_c + 1):
                fv = ws_f.cell(r_idx, c_idx).value
                vv = ws_v.cell(r_idx, c_idx).value
                if isinstance(fv, str) and fv.startswith("="):
                    s_formulas += 1
                    formula_count += 1
                if cell_has_excel_error(vv):
                    s_errors += 1
                    errors.append(
                        {
                            "sheet": name,
                            "cell": ws_f.cell(r_idx, c_idx).coordinate,
                            "value": str(vv),
                            "formula": str(fv) if isinstance(fv, str) and fv.startswith("=") else "",
                        }
                    )
                if r_idx <= 6 and c_idx <= 12:
                    show = vv if vv is not None else fv
                    row_vals.append("" if show is None else str(show)[:60])
            if r_idx <= 6 and any(x != "" for x in row_vals):
                preview_rows.append(row_vals)

        sheets_summary.append(
            {
                "name": name,
                "rows": max_r,
                "cols": max_c,
                "merged_ranges": len(ws_f.merged_cells.ranges),
                "formula_count": s_formulas,
                "error_count": s_errors,
                "preview": preview_rows,
            }
        )

    return {
        "sheet_count": len(wb_f.sheetnames),
        "sheets": sheets_summary,
        "total_formulas": formula_count,
        "error_count": len(errors),
        "errors": errors[:50],
    }


def inspect_spreadsheet_file(path: Path) -> dict[str, Any]:
    ext = path.suffix.lower()
    container = detect_container(path)

    # Fast path for .xlsx
    if container == "ooxml-xlsx":
        audit = audit_xlsx_workbook(path)
        return {
            "file": str(path),
            "kind": "spreadsheet",
            "extension": ext,
            "container": container,
            "engine": "openpyxl",
            "size_bytes": path.stat().st_size,
            **audit,
        }

    # Fast read-only path via python-calamine for .xls / .xlsb / .ods
    if ext in (".xls", ".xlsb", ".ods"):
        try:
            from python_calamine import CalamineWorkbook

            cb = CalamineWorkbook.from_path(str(path))
            sheets = []
            for name in cb.sheet_names:
                rows = cb.get_sheet_by_name(name).to_python()
                max_r = len(rows)
                max_c = max((len(r) for r in rows), default=0)
                preview = [[str(v)[:60] if v is not None else "" for v in r[:12]] for r in rows[:6]]
                sheets.append({"name": name, "rows": max_r, "cols": max_c, "preview": preview})
            return {
                "file": str(path),
                "kind": "spreadsheet",
                "extension": ext,
                "container": container,
                "engine": "calamine",
                "size_bytes": path.stat().st_size,
                "sheet_count": len(sheets),
                "sheets": sheets,
            }
        except Exception:
            pass

    # General fallback via normalize_to_xlsx (handles .et, .csv, exotic .xls)
    with tempfile.TemporaryDirectory(prefix="loom_xls_") as td:
        xlsx_p, engine = normalize_to_xlsx(path, Path(td))
        audit = audit_xlsx_workbook(xlsx_p)
        return {
            "file": str(path),
            "kind": "spreadsheet",
            "extension": ext,
            "container": container,
            "engine": engine,
            "size_bytes": path.stat().st_size,
            **audit,
        }


def parse_a1_range(range_str: str) -> tuple[int, int, int, int]:
    from openpyxl.utils import range_boundaries

    min_c, min_r, max_c, max_r = range_boundaries(range_str)
    return min_r, max_r, min_c, max_c


def read_spreadsheet_file(
    path: Path,
    sheet_name: str | None,
    cell_range: str | None,
    row_range: tuple[int, int] | None,
    include_formulas: bool,
) -> dict[str, Any]:
    import openpyxl
    from openpyxl.utils import get_column_letter

    with tempfile.TemporaryDirectory(prefix="loom_read_xls_") as td:
        xlsx_p, engine = normalize_to_xlsx(path, Path(td))
        wb_f = openpyxl.load_workbook(str(xlsx_p), data_only=False)
        wb_v = openpyxl.load_workbook(str(xlsx_p), data_only=True)

        target_sheets = [sheet_name] if sheet_name else wb_f.sheetnames
        out_sheets = []
        for sname in target_sheets:
            if sname not in wb_f.sheetnames:
                raise ValueError(f"Sheet not found: {sname}. Available: {wb_f.sheetnames}")
            ws_f = wb_f[sname]
            ws_v = wb_v[sname]
            max_r = ws_f.max_row or 0
            max_c = ws_f.max_column or 0
            if cell_range:
                r1, r2, c1, c2 = parse_a1_range(cell_range)
                r2 = min(r2, max_r) if max_r else r2
                c2 = min(c2, max_c) if max_c else c2
            elif row_range:
                r1, r2 = max(1, row_range[0]), min(max_r, row_range[1])
                c1, c2 = 1, max_c
            else:
                r1, r2 = 1, min(max_r, 120)
                c1, c2 = 1, min(max_c, 30)

            rows_out = []
            formulas_out = []
            for r in range(r1, r2 + 1):
                row_vals = []
                for c in range(c1, c2 + 1):
                    fv = ws_f.cell(r, c).value
                    vv = ws_v.cell(r, c).value
                    if include_formulas and isinstance(fv, str) and fv.startswith("="):
                        coord = f"{get_column_letter(c)}{r}"
                        formulas_out.append({"cell": coord, "formula": fv, "value": vv})
                        row_vals.append(f"{vv} [{fv}]" if vv is not None else fv)
                    else:
                        v = vv if vv is not None else fv
                        if isinstance(v, (dt.datetime, dt.date)):
                            row_vals.append(v.isoformat())
                        else:
                            row_vals.append("" if v is None else v)
                if any(x != "" for x in row_vals):
                    rows_out.append({"row": r, "values": row_vals})

            out_sheets.append(
                {
                    "name": sname,
                    "total_rows": max_r,
                    "total_cols": max_c,
                    "col_headers": [get_column_letter(c) for c in range(c1, c2 + 1)],
                    "rows": rows_out,
                    "formulas": formulas_out if include_formulas else [],
                    "truncated": (r2 < max_r) or (c2 < max_c),
                }
            )
        return {
            "file": str(path),
            "kind": "spreadsheet",
            "engine": engine,
            "sheets": out_sheets,
        }


# ---------------------------------------------------------------------------
# Style-Preserving In-Place DOCX Editor (OOXML)
# ---------------------------------------------------------------------------


def replace_in_paragraph_preserve_style(para_el: etree._Element, old: str, new: str) -> int:
    """Replace `old` with `new` inside a `<w:p>` element even when `old` spans multiple `<w:r><w:t>` runs,
    preserving the formatting (`<w:rPr>`) of the first matched run."""
    if not old or old == new:
        return 0
    t_elems = para_el.findall(f".//{w_tag('t')}")
    if not t_elems:
        return 0
    full = "".join(t.text or "" for t in t_elems)
    if old not in full:
        return 0

    count = 0
    search_from = 0
    while True:
        t_elems = para_el.findall(f".//{w_tag('t')}")
        texts = [t.text or "" for t in t_elems]
        full = "".join(texts)
        pos = full.find(old, search_from)
        if pos < 0:
            break
        end = pos + len(old)
        offsets: list[tuple[int, int]] = []
        cursor = 0
        for idx, s in enumerate(texts):
            offsets.append((cursor, cursor + len(s)))
            cursor += len(s)

        first_idx = None
        for idx, (s0, s1) in enumerate(offsets):
            if s1 <= pos or s0 >= end:
                continue
            t_el = t_elems[idx]
            cur_txt = texts[idx]
            local_start = max(0, pos - s0)
            local_end = min(len(cur_txt), end - s0)
            if first_idx is None:
                first_idx = idx
                replaced = cur_txt[:local_start] + new + cur_txt[local_end:]
                t_el.text = replaced
                t_el.set(f"{{{XML_NS}}}space", "preserve")
            else:
                t_el.text = cur_txt[:local_start] + cur_txt[local_end:]
                t_el.set(f"{{{XML_NS}}}space", "preserve")
        count += 1
        search_from = pos + len(new)
    return count


def track_replace_in_paragraph(para_el: etree._Element, old: str, new: str, author: str, rev_id: int) -> int:
    """Insert real OOXML Track Changes (`<w:del>` + `<w:ins>`) replacing `old` with `new`."""
    now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    runs = para_el.findall(w_tag("r"))
    full = "".join("".join(t.text or "" for t in r.findall(w_tag("t"))) for r in runs)
    if old not in full:
        return 0

    # Rebuild matched run cleanly if contained in a single run, else coalesce into first matched run's rPr
    for r in runs:
        t_nodes = r.findall(w_tag("t"))
        r_text = "".join(t.text or "" for t in t_nodes)
        pos = r_text.find(old)
        if pos >= 0:
            rpr = r.find(w_tag("rPr"))
            prefix = r_text[:pos]
            suffix = r_text[pos + len(old) :]
            parent = r.getparent()
            idx = list(parent).index(r)
            parent.remove(r)

            def make_run(txt: str, is_del: bool = False) -> etree._Element:
                nr = etree.Element(w_tag("r"))
                if rpr is not None:
                    nr.append(copy.deepcopy(rpr))
                tn = etree.SubElement(nr, w_tag("delText" if is_del else "t"))
                tn.set(f"{{{XML_NS}}}space", "preserve")
                tn.text = txt
                return nr

            inserted_nodes: list[etree._Element] = []
            if prefix:
                inserted_nodes.append(make_run(prefix))
            del_el = etree.Element(w_tag("del"))
            del_el.set(w_tag("id"), str(rev_id))
            del_el.set(w_tag("author"), author)
            del_el.set(w_tag("date"), now_iso)
            del_el.append(make_run(old, is_del=True))
            inserted_nodes.append(del_el)

            if new:
                ins_el = etree.Element(w_tag("ins"))
                ins_el.set(w_tag("id"), str(rev_id + 1))
                ins_el.set(w_tag("author"), author)
                ins_el.set(w_tag("date"), now_iso)
                ins_el.append(make_run(new, is_del=False))
                inserted_nodes.append(ins_el)

            if suffix:
                inserted_nodes.append(make_run(suffix))

            for offset, node in enumerate(inserted_nodes):
                parent.insert(idx + offset, node)
            return 1

    # Cross-run fallback: coalesce runs preserving first run's style, then apply track replace
    if runs and old in full:
        rpr = runs[0].find(w_tag("rPr"))
        for r in runs:
            para_el.remove(r)
        nr = etree.Element(w_tag("r"))
        if rpr is not None:
            nr.append(copy.deepcopy(rpr))
        tn = etree.SubElement(nr, w_tag("t"))
        tn.set(f"{{{XML_NS}}}space", "preserve")
        tn.text = full
        para_el.append(nr)
        return track_replace_in_paragraph(para_el, old, new, author, rev_id)
    return 0


def add_ooxml_comments(docx_path: Path, pending_comments: list[dict[str, Any]], author_default: str) -> int:
    """Inject valid `word/comments.xml` + relationships + content types + range markers into a `.docx`."""
    if not pending_comments:
        return 0
    now_iso = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    with zipfile.ZipFile(docx_path, "r") as zin:
        files = {name: zin.read(name) for name in zin.namelist()}

    doc_root = etree.fromstring(files["word/document.xml"])
    if "word/comments.xml" in files:
        comm_root = etree.fromstring(files["word/comments.xml"])
        existing_ids = [int(c.get(w_tag("id"), "0")) for c in comm_root.findall(w_tag("comment")) if c.get(w_tag("id"), "").isdigit()]
        next_cid = (max(existing_ids) + 1) if existing_ids else 1
    else:
        comm_root = etree.Element(w_tag("comments"), nsmap={"w": W_NS})
        next_cid = 1

    body = doc_root.find(w_tag("body"))
    paras = body.findall(f".//{w_tag('p')}") if body is not None else []
    added = 0

    for item in pending_comments:
        p_idx = item.get("paragraph_index")
        match_text = item.get("match_text", "")
        comment_text = item.get("comment", "")
        author = item.get("author", author_default)
        target_p = None
        if isinstance(p_idx, int) and 0 <= p_idx < len(paras):
            target_p = paras[p_idx]
        elif match_text:
            for p in paras:
                pt = "".join(t.text or "" for t in p.findall(f".//{w_tag('t')}"))
                if match_text in pt:
                    target_p = p
                    break
        if target_p is None:
            continue

        cid_str = str(next_cid)
        next_cid += 1

        # Add comment entry
        c_el = etree.SubElement(comm_root, w_tag("comment"))
        c_el.set(w_tag("id"), cid_str)
        c_el.set(w_tag("author"), author)
        c_el.set(w_tag("date"), now_iso)
        cp = etree.SubElement(c_el, w_tag("p"))
        cr = etree.SubElement(cp, w_tag("r"))
        ct = etree.SubElement(cr, w_tag("t"))
        ct.set(f"{{{XML_NS}}}space", "preserve")
        ct.text = comment_text

        # Wrap paragraph runs with commentRangeStart / commentRangeEnd / commentReference
        ppr = target_p.find(w_tag("pPr"))
        start_pos = 1 if ppr is not None else 0
        crs = etree.Element(w_tag("commentRangeStart"))
        crs.set(w_tag("id"), cid_str)
        cre = etree.Element(w_tag("commentRangeEnd"))
        cre.set(w_tag("id"), cid_str)
        ref_r = etree.Element(w_tag("r"))
        ref_el = etree.SubElement(ref_r, w_tag("commentReference"))
        ref_el.set(w_tag("id"), cid_str)
        target_p.insert(start_pos, crs)
        target_p.append(cre)
        target_p.append(ref_r)
        added += 1

    if added == 0:
        return 0

    files["word/document.xml"] = etree.tostring(doc_root, xml_declaration=True, encoding="UTF-8", standalone="yes")
    files["word/comments.xml"] = etree.tostring(comm_root, xml_declaration=True, encoding="UTF-8", standalone="yes")

    # Ensure relationship in word/_rels/document.xml.rels
    rels_key = "word/_rels/document.xml.rels"
    rels_root = etree.fromstring(files[rels_key]) if rels_key in files else etree.Element(f"{{{REL_NS}}}Relationships")
    comm_rel_type = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
    has_rel = any(r.get("Type") == comm_rel_type for r in rels_root)
    if not has_rel:
        used_rids = {r.get("Id", "") for r in rels_root}
        n = 1
        while f"rId{n}" in used_rids:
            n += 1
        rel = etree.SubElement(rels_root, f"{{{REL_NS}}}Relationship")
        rel.set("Id", f"rId{n}")
        rel.set("Type", comm_rel_type)
        rel.set("Target", "comments.xml")
        files[rels_key] = etree.tostring(rels_root, xml_declaration=True, encoding="UTF-8", standalone="yes")

    # Ensure content type in [Content_Types].xml
    ct_key = "[Content_Types].xml"
    ct_root = etree.fromstring(files[ct_key])
    has_ct = any(el.get("PartName") == "/word/comments.xml" for el in ct_root)
    if not has_ct:
        ov = etree.SubElement(ct_root, f"{{{CT_NS}}}Override")
        ov.set("PartName", "/word/comments.xml")
        ov.set("ContentType", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml")
        files[ct_key] = etree.tostring(ct_root, xml_declaration=True, encoding="UTF-8", standalone="yes")

    tmp_out = docx_path.with_suffix(".tmp.docx")
    with zipfile.ZipFile(tmp_out, "w", compression=zipfile.ZIP_DEFLATED) as zout:
        for name, data in files.items():
            zout.writestr(name, data)
    shutil.move(str(tmp_out), str(docx_path))
    return added


def cmd_docx_edit(args: argparse.Namespace) -> dict[str, Any]:
    import docx

    src = Path(args.file).expanduser().resolve()
    out = Path(args.output).expanduser().resolve()
    ops = load_json_arg(args.ops, args.ops_file)
    if isinstance(ops, dict) and "ops" in ops:
        ops = ops["ops"]
    if not isinstance(ops, list):
        raise ValueError("ops must be a JSON array of edit operations")

    with tempfile.TemporaryDirectory(prefix="loom_docx_edit_") as td:
        work_src, engine = normalize_to_docx(src, Path(td))
        doc = docx.Document(str(work_src))
        report: list[dict[str, Any]] = []
        pending_comments: list[dict[str, Any]] = []
        rev_id = 100

        for idx, op in enumerate(ops):
            kind = op.get("op") or op.get("type")
            if kind == "replace_text":
                old = str(op["old"])
                new = str(op["new"])
                hits = 0
                for p in doc.paragraphs:
                    hits += replace_in_paragraph_preserve_style(p._p, old, new)
                for tbl in doc.tables:
                    for row in tbl.rows:
                        for cell in row.cells:
                            for p in cell.paragraphs:
                                hits += replace_in_paragraph_preserve_style(p._p, old, new)
                for sec in doc.sections:
                    for hf in (sec.header, sec.footer):
                        for p in hf.paragraphs:
                            hits += replace_in_paragraph_preserve_style(p._p, old, new)
                report.append({"op_index": idx, "op": kind, "hits": hits})

            elif kind == "track_replace":
                old = str(op["old"])
                new = str(op["new"])
                author = str(op.get("author", args.author))
                hits = 0
                for p in doc.paragraphs:
                    h = track_replace_in_paragraph(p._p, old, new, author, rev_id)
                    if h:
                        hits += h
                        rev_id += 2
                for tbl in doc.tables:
                    for row in tbl.rows:
                        for cell in row.cells:
                            for p in cell.paragraphs:
                                h = track_replace_in_paragraph(p._p, old, new, author, rev_id)
                                if h:
                                    hits += h
                                    rev_id += 2
                report.append({"op_index": idx, "op": kind, "hits": hits})

            elif kind == "set_paragraph":
                pi = int(op["index"])
                txt = str(op["text"])
                p = doc.paragraphs[pi]
                old_txt = p.text
                if old_txt:
                    replace_in_paragraph_preserve_style(p._p, old_txt, txt)
                else:
                    p.text = txt
                report.append({"op_index": idx, "op": kind, "paragraph_index": pi})

            elif kind == "append_paragraph":
                p = doc.add_paragraph(str(op.get("text", "")))
                if op.get("style"):
                    p.style = str(op["style"])
                report.append({"op_index": idx, "op": kind, "new_index": len(doc.paragraphs) - 1})

            elif kind == "insert_paragraph_after":
                pi = int(op["index"])
                ref_p = doc.paragraphs[pi]
                new_p = etree.Element(w_tag("p"))
                ref_ppr = ref_p._p.find(w_tag("pPr"))
                if ref_ppr is not None:
                    new_p.append(copy.deepcopy(ref_ppr))
                new_r = etree.SubElement(new_p, w_tag("r"))
                first_r = ref_p._p.find(w_tag("r"))
                if first_r is not None and first_r.find(w_tag("rPr")) is not None:
                    new_r.append(copy.deepcopy(first_r.find(w_tag("rPr"))))
                t_el = etree.SubElement(new_r, w_tag("t"))
                t_el.set(f"{{{XML_NS}}}space", "preserve")
                t_el.text = str(op.get("text", ""))
                ref_p._p.addnext(new_p)
                report.append({"op_index": idx, "op": kind, "after_index": pi})

            elif kind == "delete_paragraph":
                pi = int(op["index"])
                p_el = doc.paragraphs[pi]._p
                p_el.getparent().remove(p_el)
                report.append({"op_index": idx, "op": kind, "deleted_index": pi})

            elif kind == "set_table_cell":
                ti, ri, ci = int(op["table"]), int(op["row"]), int(op["col"])
                txt = str(op["text"])
                cell = doc.tables[ti].rows[ri].cells[ci]
                if cell.paragraphs and cell.paragraphs[0].text:
                    replace_in_paragraph_preserve_style(cell.paragraphs[0]._p, cell.paragraphs[0].text, txt)
                    for extra_p in cell.paragraphs[1:]:
                        extra_p._p.getparent().remove(extra_p._p)
                else:
                    cell.text = txt
                report.append({"op_index": idx, "op": kind, "table": ti, "row": ri, "col": ci})

            elif kind == "append_table_row":
                ti = int(op["table"])
                vals = [str(v) for v in op["values"]]
                tbl = doc.tables[ti]
                # Clone last row XML so cell borders, widths & shading stay identical
                if len(tbl.rows) > 0:
                    last_tr = copy.deepcopy(tbl.rows[-1]._tr)
                    tbl._tbl.append(last_tr)
                    new_row = tbl.rows[-1]
                else:
                    new_row = tbl.add_row()
                for ci, val in enumerate(vals):
                    if ci < len(new_row.cells):
                        cell = new_row.cells[ci]
                        if cell.paragraphs:
                            p0 = cell.paragraphs[0]
                            old_t = p0.text
                            if old_t:
                                replace_in_paragraph_preserve_style(p0._p, old_t, val)
                            else:
                                p0.text = val
                            for extra_p in cell.paragraphs[1:]:
                                extra_p._p.getparent().remove(extra_p._p)
                        else:
                            cell.text = val
                report.append({"op_index": idx, "op": kind, "table": ti, "new_row_index": len(tbl.rows) - 1})

            elif kind == "add_comment":
                pending_comments.append(op)
                report.append({"op_index": idx, "op": kind, "queued": True})

            else:
                raise ValueError(f"Unsupported docx-edit op: {kind}")

        out.parent.mkdir(parents=True, exist_ok=True)
        doc.save(str(out))

        comments_added = add_ooxml_comments(out, pending_comments, args.author)
        # Verify zip & XML integrity
        with zipfile.ZipFile(out, "r") as zf:
            etree.fromstring(zf.read("word/document.xml"))
            if "word/comments.xml" in zf.namelist():
                etree.fromstring(zf.read("word/comments.xml"))

    return {
        "ok": True,
        "input": str(src),
        "input_engine": engine,
        "output": str(out),
        "ops_applied": len(report),
        "comments_added": comments_added,
        "details": report,
    }


def set_east_asia_font(run_or_style: Any, font_name: str) -> None:
    from docx.oxml.ns import qn

    rpr = run_or_style._element.get_or_add_rPr()
    rfonts = rpr.find(qn("w:rFonts"))
    if rfonts is None:
        rfonts = etree.SubElement(rpr, qn("w:rFonts"))
    rfonts.set(qn("w:ascii"), font_name)
    rfonts.set(qn("w:hAnsi"), font_name)
    rfonts.set(qn("w:eastAsia"), font_name)


def cmd_docx_create(args: argparse.Namespace) -> dict[str, Any]:
    import docx
    from docx.shared import Pt

    spec = load_json_arg(args.spec, args.spec_file)
    out = Path(args.output).expanduser().resolve()
    doc = docx.Document()

    default_font = str(spec.get("font", "PingFang SC"))
    normal = doc.styles["Normal"]
    normal.font.name = default_font
    normal.font.size = Pt(float(spec.get("font_size", 11)))
    set_east_asia_font(normal, default_font)

    if spec.get("title"):
        h = doc.add_heading(str(spec["title"]), level=0)
        for r in h.runs:
            set_east_asia_font(r, default_font)

    for blk in spec.get("blocks", []):
        btype = blk.get("type", "paragraph")
        if btype == "heading":
            lvl = int(blk.get("level", 1))
            h = doc.add_heading(str(blk.get("text", "")), level=lvl)
            for r in h.runs:
                set_east_asia_font(r, default_font)
        elif btype == "paragraph":
            p = doc.add_paragraph()
            r = p.add_run(str(blk.get("text", "")))
            r.bold = bool(blk.get("bold", False))
            r.italic = bool(blk.get("italic", False))
            if blk.get("font_size"):
                r.font.size = Pt(float(blk["font_size"]))
            set_east_asia_font(r, str(blk.get("font", default_font)))
        elif btype in ("bullet", "numbered"):
            st_name = "List Bullet" if btype == "bullet" else "List Number"
            for item in blk.get("items", []):
                p = doc.add_paragraph(str(item), style=st_name)
                for r in p.runs:
                    set_east_asia_font(r, default_font)
        elif btype == "table":
            headers = blk.get("headers", [])
            rows = blk.get("rows", [])
            ncols = len(headers) if headers else (len(rows[0]) if rows else 0)
            if ncols > 0:
                tbl = doc.add_table(rows=0, cols=ncols)
                tbl.style = "Table Grid"
                if headers:
                    hr = tbl.add_row()
                    for ci, hv in enumerate(headers):
                        hr.cells[ci].text = str(hv)
                        for p in hr.cells[ci].paragraphs:
                            for r in p.runs:
                                r.bold = True
                                set_east_asia_font(r, default_font)
                for rv in rows:
                    rr = tbl.add_row()
                    for ci, cv in enumerate(rv[:ncols]):
                        rr.cells[ci].text = str(cv)
                        for p in rr.cells[ci].paragraphs:
                            for r in p.runs:
                                set_east_asia_font(r, default_font)
        elif btype == "page_break":
            doc.add_page_break()

    out.parent.mkdir(parents=True, exist_ok=True)
    doc.save(str(out))
    return {"ok": True, "output": str(out), "paragraphs": len(doc.paragraphs), "tables": len(doc.tables)}


# ---------------------------------------------------------------------------
# Style-Preserving In-Place XLSX Editor & Creator
# ---------------------------------------------------------------------------


def recalc_xlsx_with_soffice(xlsx_path: Path) -> bool:
    if not find_soffice():
        return False
    with tempfile.TemporaryDirectory(prefix="loom_recalc_") as td:
        recalced = run_soffice_convert(xlsx_path, "xlsx", Path(td))
        shutil.copyfile(str(recalced), str(xlsx_path))
    return True


def autofit_sheet_columns(ws: Any) -> None:
    from openpyxl.utils import get_column_letter

    for col_idx in range(1, (ws.max_column or 0) + 1):
        max_w = 8
        for row_idx in range(1, min((ws.max_row or 0) + 1, 500)):
            val = ws.cell(row_idx, col_idx).value
            if val is None:
                continue
            s = str(val)
            # Approximate CJK wide chars as 2 columns
            w = sum(2 if ord(ch) > 127 else 1 for ch in s.split("\n")[0])
            if w + 3 > max_w:
                max_w = w + 3
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max_w, 52)


def cmd_xlsx_edit(args: argparse.Namespace) -> dict[str, Any]:
    import openpyxl

    src = Path(args.file).expanduser().resolve()
    out = Path(args.output).expanduser().resolve()
    ops = load_json_arg(args.ops, args.ops_file)
    if isinstance(ops, dict) and "ops" in ops:
        ops = ops["ops"]
    if not isinstance(ops, list):
        raise ValueError("ops must be a JSON array of edit operations")

    with tempfile.TemporaryDirectory(prefix="loom_xlsx_edit_") as td:
        work_src, engine = normalize_to_xlsx(src, Path(td))
        wb = openpyxl.load_workbook(str(work_src))
        report: list[dict[str, Any]] = []

        def get_ws(op: dict[str, Any]) -> Any:
            sname = op.get("sheet")
            return wb[sname] if sname else wb.active

        for idx, op in enumerate(ops):
            kind = op.get("op") or op.get("type")
            if kind == "set_cell":
                ws = get_ws(op)
                cell = ws[str(op["cell"])]
                cell.value = op["value"]
                if op.get("number_format"):
                    cell.number_format = str(op["number_format"])
                report.append({"op_index": idx, "op": kind, "sheet": ws.title, "cell": cell.coordinate})

            elif kind == "set_cells":
                ws = get_ws(op)
                cells_map = op["cells"]
                for coord, val in cells_map.items():
                    ws[str(coord)].value = val
                report.append({"op_index": idx, "op": kind, "sheet": ws.title, "count": len(cells_map)})

            elif kind == "append_rows":
                ws = get_ws(op)
                copy_style = bool(op.get("copy_style", True))
                template_row = ws.max_row if (copy_style and ws.max_row and ws.max_row >= 2) else None
                added = 0
                for row_vals in op["rows"]:
                    new_r = (ws.max_row or 0) + 1
                    for ci, val in enumerate(row_vals, start=1):
                        c = ws.cell(new_r, ci, value=val)
                        if template_row:
                            tc = ws.cell(template_row, ci)
                            if tc.has_style:
                                c.font = copy.copy(tc.font)
                                c.fill = copy.copy(tc.fill)
                                c.border = copy.copy(tc.border)
                                c.alignment = copy.copy(tc.alignment)
                                c.number_format = tc.number_format
                    added += 1
                report.append({"op_index": idx, "op": kind, "sheet": ws.title, "rows_added": added})

            elif kind == "insert_rows":
                ws = get_ws(op)
                ws.insert_rows(int(op["at"]), amount=int(op.get("amount", 1)))
                report.append({"op_index": idx, "op": kind, "sheet": ws.title})

            elif kind == "delete_rows":
                ws = get_ws(op)
                ws.delete_rows(int(op["at"]), amount=int(op.get("amount", 1)))
                report.append({"op_index": idx, "op": kind, "sheet": ws.title})

            elif kind == "add_sheet":
                title = str(op["name"])
                ws = wb.create_sheet(title=title)
                if op.get("headers"):
                    ws.append(op["headers"])
                for r in op.get("rows", []):
                    ws.append(r)
                report.append({"op_index": idx, "op": kind, "sheet": ws.title})

            elif kind == "copy_sheet":
                src_ws = wb[str(op["from"])]
                dst_ws = wb.copy_worksheet(src_ws)
                dst_ws.title = str(op["to"])
                report.append({"op_index": idx, "op": kind, "sheet": dst_ws.title})

            elif kind == "rename_sheet":
                ws = wb[str(op["from"])]
                ws.title = str(op["to"])
                report.append({"op_index": idx, "op": kind, "sheet": ws.title})

            elif kind == "delete_sheet":
                del wb[str(op["name"])]
                report.append({"op_index": idx, "op": kind, "sheet": str(op["name"])})

            elif kind == "replace_text":
                old = str(op["old"])
                new = str(op["new"])
                targets = [wb[op["sheet"]]] if op.get("sheet") else [wb[n] for n in wb.sheetnames]
                hits = 0
                for ws in targets:
                    for row in ws.iter_rows():
                        for cell in row:
                            if isinstance(cell.value, str) and not cell.value.startswith("=") and old in cell.value:
                                cell.value = cell.value.replace(old, new)
                                hits += 1
                report.append({"op_index": idx, "op": kind, "hits": hits})

            elif kind == "autofit_columns":
                targets = [wb[op["sheet"]]] if op.get("sheet") else [wb[n] for n in wb.sheetnames]
                for ws in targets:
                    autofit_sheet_columns(ws)
                report.append({"op_index": idx, "op": kind})

            elif kind == "freeze_panes":
                ws = get_ws(op)
                ws.freeze_panes = str(op.get("cell", "A2"))
                report.append({"op_index": idx, "op": kind, "sheet": ws.title})

            else:
                raise ValueError(f"Unsupported xlsx-edit op: {kind}")

        out.parent.mkdir(parents=True, exist_ok=True)
        wb.save(str(out))

    recalced = False
    if args.recalc:
        recalced = recalc_xlsx_with_soffice(out)

    audit = audit_xlsx_workbook(out)
    return {
        "ok": audit["error_count"] == 0,
        "input": str(src),
        "input_engine": engine,
        "output": str(out),
        "ops_applied": len(report),
        "recalculated": recalced,
        "formula_count": audit["total_formulas"],
        "formula_errors": audit["errors"],
        "details": report,
    }


def cmd_xlsx_create(args: argparse.Namespace) -> dict[str, Any]:
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    spec = load_json_arg(args.spec, args.spec_file)
    out = Path(args.output).expanduser().resolve()
    wb = openpyxl.Workbook()
    wb.remove(wb.active)

    thin = Side(style="thin", color="D4D4D8")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)
    hdr_fill = PatternFill(fill_type="solid", start_color="F4F4F5", end_color="F4F4F5")
    hdr_font = Font(name="PingFang SC", size=11, bold=True, color="18181B")
    body_font = Font(name="PingFang SC", size=11, color="18181B")

    for sh in spec.get("sheets", []):
        ws = wb.create_sheet(title=str(sh.get("name", "Sheet1"))[:31])
        headers = sh.get("headers", [])
        if headers:
            ws.append(headers)
            for ci in range(1, len(headers) + 1):
                c = ws.cell(1, ci)
                c.font = hdr_font
                c.fill = hdr_fill
                c.border = border
                c.alignment = Alignment(vertical="center")
        for r in sh.get("rows", []):
            ws.append(r)
            cur_r = ws.max_row
            for ci in range(1, len(r) + 1):
                c = ws.cell(cur_r, ci)
                c.font = body_font
                c.border = border
        for coord, fmt in sh.get("number_formats", {}).items():
            ws[str(coord)].number_format = str(fmt)
        if sh.get("freeze_panes", True) and headers:
            ws.freeze_panes = "A2"
        autofit_sheet_columns(ws)

    if not wb.sheetnames:
        wb.create_sheet(title="Sheet1")

    out.parent.mkdir(parents=True, exist_ok=True)
    wb.save(str(out))

    recalced = False
    if args.recalc:
        recalced = recalc_xlsx_with_soffice(out)

    audit = audit_xlsx_workbook(out)
    return {
        "ok": audit["error_count"] == 0,
        "output": str(out),
        "sheet_count": audit["sheet_count"],
        "recalculated": recalced,
        "formula_count": audit["total_formulas"],
        "formula_errors": audit["errors"],
    }


# ---------------------------------------------------------------------------
# Convert & Visual Render Commands
# ---------------------------------------------------------------------------


def cmd_convert(args: argparse.Namespace) -> dict[str, Any]:
    src = Path(args.file).expanduser().resolve()
    to_ext = args.to.lower().lstrip(".")
    out = Path(args.output).expanduser().resolve() if args.output else src.with_suffix(f".{to_ext}")
    out.parent.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="loom_conv_") as td:
        td_path = Path(td)
        engine = ""
        if to_ext == "docx":
            res_p, engine = normalize_to_docx(src, td_path)
            if res_p != out:
                shutil.copyfile(str(res_p), str(out))
        elif to_ext == "xlsx":
            res_p, engine = normalize_to_xlsx(src, td_path)
            if res_p != out:
                shutil.copyfile(str(res_p), str(out))
        elif to_ext == "pdf":
            res_p = run_soffice_convert(src, "pdf", td_path)
            shutil.copyfile(str(res_p), str(out))
            engine = "libreoffice"
        elif to_ext in ("txt", "md"):
            ext = src.suffix.lower()
            if ext in (".xlsx", ".xls", ".xlsb", ".ods", ".et", ".csv"):
                data = read_spreadsheet_file(src, None, None, (1, 500), False)
                out.write_text(format_read_markdown(data), encoding="utf-8")
                engine = data["engine"]
            else:
                try:
                    docx_p, engine = normalize_to_docx(src, td_path)
                    data = read_docx_file(docx_p, src, engine, None, True, True, True)
                    out.write_text(format_read_markdown(data), encoding="utf-8")
                except Exception:
                    if find_textutil() and ext in (".doc", ".rtf", ".odt"):
                        run_textutil_convert(src, "txt", out)
                        engine = "textutil"
                    else:
                        txt = extract_ole2_fallback_text(src)
                        out.write_text(txt, encoding="utf-8")
                        engine = "ole2-fallback"
        else:
            res_p = run_soffice_convert(src, to_ext, td_path)
            shutil.copyfile(str(res_p), str(out))
            engine = "libreoffice"

    return {"ok": True, "input": str(src), "output": str(out), "format": to_ext, "engine": engine}


def parse_page_spec(spec: str, total: int) -> list[int]:
    pages: list[int] = []
    for part in spec.split(","):
        part = part.strip()
        if not part:
            continue
        if "-" in part:
            a, b = part.split("-", 1)
            lo = max(1, int(a))
            hi = min(total, int(b))
            pages.extend(range(lo, hi + 1))
        else:
            p = int(part)
            if 1 <= p <= total:
                pages.append(p)
    return sorted(set(pages))


def cmd_render(args: argparse.Namespace) -> dict[str, Any]:
    import pypdfium2 as pdfium

    src = Path(args.file).expanduser().resolve()
    out_dir = Path(args.out_dir).expanduser().resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    dpi = int(args.dpi)
    scale = dpi / 72.0

    with tempfile.TemporaryDirectory(prefix="loom_render_") as td:
        if src.suffix.lower() == ".pdf" or detect_container(src) == "pdf":
            pdf_path = src
        else:
            pdf_path = run_soffice_convert(src, "pdf", Path(td))

        pdf = pdfium.PdfDocument(str(pdf_path))
        total_pages = len(pdf)
        selected = parse_page_spec(args.pages, total_pages) if args.pages else list(range(1, min(total_pages, 6) + 1))
        images: list[str] = []
        for pno in selected:
            page = pdf[pno - 1]
            bitmap = page.render(scale=scale)
            pil_img = bitmap.to_pil()
            img_path = out_dir / f"{src.stem}_page_{pno:03d}.png"
            pil_img.save(str(img_path), format="PNG")
            images.append(str(img_path))

    return {
        "ok": True,
        "input": str(src),
        "total_pages": total_pages,
        "rendered_pages": selected,
        "images": images,
    }


# ---------------------------------------------------------------------------
# High-Level Dispatch & Formatting
# ---------------------------------------------------------------------------


def load_json_arg(raw: str | None, file_path: str | None) -> Any:
    if file_path:
        return json.loads(Path(file_path).expanduser().read_text(encoding="utf-8"))
    if raw:
        return json.loads(raw)
    raise ValueError("Provide either inline JSON or a JSON file path")


def parse_range_pair(s: str | None) -> tuple[int, int] | None:
    if not s:
        return None
    if "-" in s:
        a, b = s.split("-", 1)
        return int(a), int(b)
    n = int(s)
    return n, n


def classify_ext(path: Path) -> str:
    ext = path.suffix.lower()
    cont = detect_container(path)
    if cont == "ooxml-xlsx" or ext in (".xlsx", ".xls", ".xlsb", ".ods", ".et", ".csv"):
        return "spreadsheet"
    if cont == "ooxml-docx" or ext in (".docx", ".doc", ".wps", ".rtf", ".odt"):
        return "word"
    if cont == "pdf" or ext == ".pdf":
        return "pdf"
    if cont == "ooxml-pptx" or ext in (".pptx", ".ppt", ".dps", ".odp"):
        return "presentation"
    return "unknown"


def cmd_doctor(_args: argparse.Namespace) -> dict[str, Any]:
    mods = {}
    for m in ("docx", "openpyxl", "xlrd", "python_calamine", "lxml", "olefile", "pypdfium2", "PIL"):
        try:
            __import__(m)
            mods[m] = True
        except Exception:
            mods[m] = False
    return {
        "python": sys.version.split()[0],
        "soffice": find_soffice(),
        "textutil": find_textutil(),
        "packages": mods,
    }


def cmd_inspect(args: argparse.Namespace) -> dict[str, Any]:
    path = Path(args.file).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path}")
    kind = classify_ext(path)
    if kind == "spreadsheet":
        return inspect_spreadsheet_file(path)
    if kind == "word":
        with tempfile.TemporaryDirectory(prefix="loom_insp_") as td:
            try:
                docx_p, engine = normalize_to_docx(path, Path(td))
                return inspect_docx_file(docx_p, path, engine)
            except Exception as e:
                txt = extract_ole2_fallback_text(path)
                lines = [ln for ln in txt.splitlines() if ln.strip()]
                return {
                    "file": str(path),
                    "kind": "word",
                    "extension": path.suffix.lower(),
                    "container": detect_container(path),
                    "engine": "ole2-fallback",
                    "warning": str(e),
                    "size_bytes": path.stat().st_size,
                    "extracted_lines": len(lines),
                    "preview": [{"index": i, "text": ln[:200]} for i, ln in enumerate(lines[:15])],
                }
    if kind == "pdf":
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(str(path))
        previews = []
        for i in range(min(len(pdf), 3)):
            tp = pdf[i].get_textpage()
            previews.append({"page": i + 1, "text": tp.get_text_range()[:400]})
        return {
            "file": str(path),
            "kind": "pdf",
            "pages": len(pdf),
            "size_bytes": path.stat().st_size,
            "preview": previews,
        }
    return {
        "file": str(path),
        "kind": kind,
        "extension": path.suffix.lower(),
        "container": detect_container(path),
        "size_bytes": path.stat().st_size,
    }


def cmd_read(args: argparse.Namespace) -> dict[str, Any]:
    path = Path(args.file).expanduser().resolve()
    if not path.is_file():
        raise FileNotFoundError(f"File not found: {path}")
    kind = classify_ext(path)
    if kind == "spreadsheet":
        return read_spreadsheet_file(
            path,
            sheet_name=args.sheet,
            cell_range=args.range,
            row_range=parse_range_pair(args.rows),
            include_formulas=args.formulas,
        )
    if kind == "word":
        with tempfile.TemporaryDirectory(prefix="loom_read_") as td:
            try:
                docx_p, engine = normalize_to_docx(path, Path(td))
                return read_docx_file(
                    docx_p,
                    path,
                    engine,
                    para_range=parse_range_pair(args.paragraphs),
                    include_tables=not args.no_tables,
                    include_comments=args.comments,
                    include_revisions=args.revisions,
                )
            except Exception as e:
                txt = extract_ole2_fallback_text(path)
                return {
                    "file": str(path),
                    "kind": "word",
                    "engine": "ole2-fallback",
                    "warning": str(e),
                    "paragraphs": [{"index": i, "style": "", "text": ln} for i, ln in enumerate(txt.splitlines()) if ln.strip()],
                    "tables": [],
                }
    if kind == "pdf":
        import pypdfium2 as pdfium

        pdf = pdfium.PdfDocument(str(path))
        p_rng = parse_range_pair(args.paragraphs) or (1, min(len(pdf), 20))
        pages = []
        for pno in range(max(1, p_rng[0]), min(len(pdf), p_rng[1]) + 1):
            tp = pdf[pno - 1].get_textpage()
            pages.append({"page": pno, "text": tp.get_text_range()})
        return {"file": str(path), "kind": "pdf", "total_pages": len(pdf), "pages": pages}
    raise ValueError(f"Unsupported file type for read: {path.suffix}")


def format_read_markdown(data: dict[str, Any]) -> str:
    lines: list[str] = []
    kind = data.get("kind")
    lines.append(f"# {Path(data['file']).name} ({kind}, engine={data.get('engine', '')})")
    if data.get("warning"):
        lines.append(f"> Warning: {data['warning']}")
    if kind == "word":
        if data.get("headers"):
            lines.append("\n## Headers\n" + "\n".join(f"- {h}" for h in data["headers"]))
        lines.append("\n## Paragraphs")
        for p in data.get("paragraphs", []):
            st = f" ({p['style']})" if p.get("style") and p["style"] != "Normal" else ""
            lines.append(f"[P{p['index']}]{st} {p['text']}")
        for tbl in data.get("tables", []):
            lines.append(f"\n## Table {tbl['index']}")
            rows = tbl.get("rows", [])
            if rows:
                ncols = max(len(r) for r in rows)
                for ri, r in enumerate(rows):
                    padded = [c.replace("\n", " ").replace("|", "\\|") for c in r] + [""] * (ncols - len(r))
                    lines.append("| " + " | ".join(padded) + " |")
                    if ri == 0:
                        lines.append("| " + " | ".join(["---"] * ncols) + " |")
        if data.get("comments"):
            lines.append("\n## Comments")
            for c in data["comments"]:
                lines.append(f"- [#{c['id']} {c['author']} {c['date']}] {c['text']}")
        if data.get("revisions"):
            lines.append("\n## Tracked Changes")
            for rv in data["revisions"]:
                lines.append(f"- [{rv['type'].upper()} by {rv['author']}] {rv['text']}")
        if data.get("footers"):
            lines.append("\n## Footers\n" + "\n".join(f"- {f}" for f in data["footers"]))
    elif kind == "spreadsheet":
        for sh in data.get("sheets", []):
            lines.append(f"\n## Sheet: {sh['name']} ({sh['total_rows']}x{sh['total_cols']})")
            cols = sh.get("col_headers", [])
            if cols:
                lines.append("| Row | " + " | ".join(cols) + " |")
                lines.append("| --- | " + " | ".join(["---"] * len(cols)) + " |")
            for r in sh.get("rows", []):
                vals = [str(v).replace("\n", " ").replace("|", "\\|") for v in r["values"]]
                lines.append(f"| {r['row']} | " + " | ".join(vals) + " |")
            if sh.get("truncated"):
                lines.append("_(truncated — pass `--range` or `--rows` to inspect further)_")
    elif kind == "pdf":
        for pg in data.get("pages", []):
            lines.append(f"\n## Page {pg['page']}\n{pg['text']}")
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Loom Office Document Toolkit (.docx/.xlsx/.doc/.xls/.wps/.et/.pdf)")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("doctor", help="Check installed engines and Python libraries")

    pi = sub.add_parser("inspect", help="Fast structural overview of a document")
    pi.add_argument("file")
    pi.add_argument("--json", action="store_true", default=True)

    pr = sub.add_parser("read", help="Read structured content from a document")
    pr.add_argument("file")
    pr.add_argument("--sheet", default=None)
    pr.add_argument("--range", default=None, help="Excel A1 range e.g. A1:H40")
    pr.add_argument("--rows", default=None, help="Row range e.g. 1-100")
    pr.add_argument("--paragraphs", default=None, help="Paragraph/page range e.g. 0-80")
    pr.add_argument("--no-tables", action="store_true")
    pr.add_argument("--comments", action="store_true", default=True)
    pr.add_argument("--revisions", action="store_true", default=True)
    pr.add_argument("--formulas", action="store_true", default=False)
    pr.add_argument("--max-chars", type=int, default=20000)
    pr.add_argument("--json", action="store_true", default=False)

    pc = sub.add_parser("convert", help="Convert between Office/WPS/PDF/text formats")
    pc.add_argument("file")
    pc.add_argument("--to", required=True, help="Target extension: docx, xlsx, pdf, txt, md")
    pc.add_argument("-o", "--output", default=None)

    pde = sub.add_parser("docx-edit", help="Style-preserving in-place OOXML .docx edit")
    pde.add_argument("file")
    pde.add_argument("-o", "--output", required=True)
    pde.add_argument("--ops", default=None, help="JSON array of edit ops")
    pde.add_argument("--ops-file", default=None, help="Path to JSON ops file")
    pde.add_argument("--author", default="Loom")

    pdc = sub.add_parser("docx-create", help="Create a new .docx from structured JSON spec")
    pdc.add_argument("-o", "--output", required=True)
    pdc.add_argument("--spec", default=None)
    pdc.add_argument("--spec-file", default=None)

    pxe = sub.add_parser("xlsx-edit", help="Style-preserving in-place .xlsx edit + formula audit")
    pxe.add_argument("file")
    pxe.add_argument("-o", "--output", required=True)
    pxe.add_argument("--ops", default=None)
    pxe.add_argument("--ops-file", default=None)
    pxe.add_argument("--recalc", action="store_true", default=False)

    pxc = sub.add_parser("xlsx-create", help="Create a new .xlsx from structured JSON spec")
    pxc.add_argument("-o", "--output", required=True)
    pxc.add_argument("--spec", default=None)
    pxc.add_argument("--spec-file", default=None)
    pxc.add_argument("--recalc", action="store_true", default=False)

    prn = sub.add_parser("render", help="Render document pages to PNG for visual inspection")
    prn.add_argument("file")
    prn.add_argument("--out-dir", required=True)
    prn.add_argument("--pages", default=None, help="Page range e.g. 1-5 or 1,3")
    prn.add_argument("--dpi", type=int, default=150)

    return p


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()
    try:
        if args.cmd == "doctor":
            res = cmd_doctor(args)
        elif args.cmd == "inspect":
            res = cmd_inspect(args)
        elif args.cmd == "read":
            res = cmd_read(args)
            if not args.json:
                text = format_read_markdown(res)
                if len(text) > args.max_chars:
                    text = text[: args.max_chars] + f"\n\n... [truncated at {args.max_chars} chars]"
                print(text)
                return 0
        elif args.cmd == "convert":
            res = cmd_convert(args)
        elif args.cmd == "docx-edit":
            res = cmd_docx_edit(args)
        elif args.cmd == "docx-create":
            res = cmd_docx_create(args)
        elif args.cmd == "xlsx-edit":
            res = cmd_xlsx_edit(args)
        elif args.cmd == "xlsx-create":
            res = cmd_xlsx_create(args)
        elif args.cmd == "render":
            res = cmd_render(args)
        else:
            raise ValueError(f"Unknown command: {args.cmd}")

        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
