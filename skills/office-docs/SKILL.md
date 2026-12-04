---
name: office-docs
description: 处理 docx、xlsx、doc、xls、wps、.et、dps、rtf、odt、ods、word、excel、表格、文档、合同、报表、批注、修订、公式校验与排版检查
activation: per-message
---
Use the bundled toolkit script `<SKILL_DIR>/scripts/office_doc.py` (invoked via `uv run --script <SKILL_DIR>/scripts/office_doc.py ...`) for all Office and WPS document tasks (`.docx`, `.xlsx`, `.doc`, `.xls`, `.wps`, `.et`, `.dps`, `.rtf`, `.odt`, `.ods`).

## Mandatory Workflow

1. **Inspect first, edit second**:
   - Run `inspect <file>` before editing to check container format, headings, tables, sheets, comments, tracked changes, and formula errors.
   - Use `read <file>` (with `--sheet`, `--range`, `--rows`, `--paragraphs`, `--formulas`) to read only the needed sections instead of dumping huge files.

2. **Preserve formatting on existing `.docx` / `.xlsx`**:
   - **Never** convert an existing `.docx` to Markdown/plain text and regenerate it from scratch — that destroys styles, fonts, headers/footers, and table borders.
   - Use `docx-edit` for in-place OOXML edits: `replace_text` (handles split runs across `<w:r>`), `set_paragraph`, `insert_paragraph_after`, `set_table_cell`, `append_table_row` (clones row styling), `track_replace` (real Word Track Changes), and `add_comment` (real OOXML comments).
   - Use `xlsx-edit` for in-place Excel edits: `set_cell`, `set_cells`, `append_rows` (copies row style), `add_sheet`, `copy_sheet`, `replace_text`, `autofit_columns`, `freeze_panes`.

3. **Legacy & WPS formats (`.doc`, `.xls`, `.wps`, `.et`, `.dps`)**:
   - `inspect`, `read`, `docx-edit`, and `xlsx-edit` automatically normalize legacy/WPS inputs via LibreOffice (`soffice`) when available (with macOS `textutil` / `calamine` / `xlrd` fallbacks).
   - When editing `.doc` or `.wps`, output `.docx` (or `.xlsx` for `.xls`/`.et`) and tell the user clearly about the normalized output format. If `soffice` is missing on the host, run `doctor` and inform the user (`brew install --cask libreoffice`).

4. **Verify formulas and visual layout before delivering**:
   - For `.xlsx`, pass `--recalc` (when LibreOffice is available) and verify `formula_errors` is empty (`#REF!`, `#DIV/0!`, `#VALUE!`, `#NAME?`, `#N/A`, `#NUM!`).
   - For important formatted deliverables (contracts, reports, complex tables), run `render <out_file> --out-dir <tmp_dir> --pages 1-3` and call `read_file` on the generated PNG images to visually verify layout, Chinese font rendering, and table wrapping.
   - Deliver output files back to the user via `send_message(text=..., files=["/abs/path/to/output.docx"])` so WebUI and IM users receive downloadable attachments directly.

## Quick Command Reference

```sh
SCRIPT="<SKILL_DIR>/scripts/office_doc.py"
uv run --script "$SCRIPT" doctor
uv run --script "$SCRIPT" inspect /path/to/file.wps
uv run --script "$SCRIPT" read /path/to/file.xlsx --sheet Sheet1 --range A1:H40 --formulas
uv run --script "$SCRIPT" convert /path/to/old.doc --to docx -o /path/to/new.docx
uv run --script "$SCRIPT" docx-edit /path/to/in.docx -o /path/to/out.docx --ops-file ops.json
uv run --script "$SCRIPT" docx-create -o /path/to/new.docx --spec-file spec.json
uv run --script "$SCRIPT" xlsx-edit /path/to/in.xlsx -o /path/to/out.xlsx --ops-file ops.json --recalc
uv run --script "$SCRIPT" xlsx-create -o /path/to/new.xlsx --spec-file spec.json --recalc
uv run --script "$SCRIPT" render /path/to/out.docx --out-dir /tmp/preview --pages 1-3
```
