# WC-2026-12-06-tsv-formula-after-collapse — the formula rule reads what the spreadsheet reads

- **Date:** 2026-12-06 (RC deep audit RCX-226; lane W11).
- **Why:** `tsvCell` neutralized BEFORE its `[\t\n\r]+ → ' '` collapse, so `\n=HYPERLINK(…)` was
  written ` =HYPERLINK(…)` with no prefix; and the kernel rule only tested the first character,
  so ` =1+1` (an importer that trims — LibreOffice "Trim spaces", Sheets — reads `=1+1`) was
  never prefixed in CSV, TSV or diffusion CSV.
- **Shape before:** `neutralize = /^[=+\-@\t\r]/`; TSV = `neutralize(v).collapse()`.
- **Shape after:**
  1. Kernel rule (`src/core/files/spreadsheet_formula.ts`, ONE rule for every delimited file):
     prefix `'` when the value starts with `=`/`+`/`-`/`@` after any leading whitespace, or with
     TAB/CR (unchanged).
  2. TSV = `neutralize(collapse(v))`: the rule meets the bytes the file holds.
- **Byte changes:** values led by blanks then a trigger (` =x`, `\n-1`, ` @x`) gain the `'`
  prefix in tool_export CSV/TSV and diffusion CSV. A TSV value led by TAB/CR/LF then plain text
  (`\tabc`) is now ` abc` (was `' abc`): collapsed, nothing executable follows. The frozen client
  oracle in `tool_export_delimited_html_writers_native` carries this divergence explicitly.
- **Gates:** `test/unit/tool_export_delimited_html_writers_native.test.ts` (RCX-226 leg: `\n=`,
  `\r\n+`, `\t-`, ` =`, `  @` → prefixed in TSV and CSV; plain blank-led control; D: blank-led
  leads), `test/unit/export_download_safety_tripwire.test.ts` (payloads `\n\t=1+1`, ` =1+1`;
  132-lead agreement on the collapsed value). Mutants red: old TSV order, old kernel rule.
