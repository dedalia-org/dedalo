# WC-2026-12-24-rdf-import-named-language — the RDF import is told the language of untagged texts

- **Date:** 2026-12-24 (Phase C2 re-audit, RDA-916, RDA-934).
- **Decision:** the language a form shows is the language written. It is an option of the import,
  no longer a side effect on the session.
- **Code:** `tools/tool_import_rdf/server/index.ts` (`untaggedLang`),
  `tools/tool_import_rdf/js/render_tool_import_rdf.js` (`render_default_lang`).

## Shape before → after

| | Before | After |
|---|---|---|
| `tool_import_rdf::get_rdf_data` options | no language | optional `data_lang`: the data language untagged literals are written in |
| `data_lang` not declared by the installation, or `lg-nolan` | — | 400 `request.invalid_options`, before any fetch |
| `data_lang` absent | the session's data language | unchanged |
| the form's selector | the interface language; a change posted `change_lang` (interface and data language of the session) | the data language, out of `dedalo_data_langs`; a change posts nothing |
| a plan whose operations name records with identifiers of 1 KiB or more | the identifier counted once | counted in every operation that names it: past `DEDALO_RDF_PLAN_MAX_WEIGHT` the IRI answers `tool.rdf_graph_too_large` (bound `plan_weight`), as before for other texts |

- **Records already stored:** unchanged. The report of a past import names the language written.
- **Gates:** `test/unit/tool_import_rdf.test.ts` (RDA-916), `test/unit/rdf_import_bounds_native.test.ts`
  (RDA-934), `client/dedalo/test/client/js/test_tool_import_rdf.js`.
