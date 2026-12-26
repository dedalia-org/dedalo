# WC-2026-12-24-diffusion-term-parts — a published term is one part per component: each picks its own language, several values of one join with ` | `, and a part that is a link publishes the linked record's term

- **Date:** 2026-12-24.
- **Decision:** owner request (publication equal to the v6 one for numisdata29). Code:
  `src/diffusion/resolve/term_record.ts` (the rules), `src/diffusion/resolve/resolver.ts`
  (`termRecordOf`, `termPartsOf`), `src/diffusion/resolve/rewriters.ts` (`filterBySectionTipo`),
  `src/diffusion/plan/compile.ts` (`reportUntranslatedOption`).
- **Shape before (PHP):** v6 resolved each term component by itself: `04, Cabeza femenina`,
  `Arse | Saguntum`, and a catalogue entry whose term is a link published the mint's name. Its
  `parent_section_tipo` compared the section the TERM links to. TS before this entry merged every
  component per language and chose one language for the whole term (`Cabeza femenina`), joined the
  values of one component with `, `, and gave no term to a link: `parents_text` and the columns
  filtered by the term's section published NULL.
- **Shape after (TS):** per term component: the language is chosen for that component (requested →
  main → without language → project languages → any); its values join with ` | `; components join
  with `, `. A component holding only empty items keeps its slot (`Folguera Crespo et al., `); one
  holding no item has none. A relation component publishes its targets' terms joined with ` | `,
  each target asked the reader's access first; terms quoting each other end with nothing.
  `parent_section_tipo` keeps a node of that section OR a node whose term links to it.
- **New option:** `untranslated` of `parser_locator::parents`. `"all"` (default): a component with
  no value in the row's language publishes every value of the fallback language. `"first"`: only
  the first, as v6 did (`Arse` in the English row, `Arse | Saguntum` in the Spanish one). Any
  other value refuses the compile.
- **Not reproduced:** v6 trimmed a term's outer spaces on some paths (`Morella ` → `Morella`).
- **Reason:** a term's parts are independent values; dropping one publishes another name.
- **Gate reconciliation:** no fixture edit. Gates: `test/unit/diffusion_term_record.test.ts`
  (rules), `test/unit/diffusion_ddo_hop_native.test.ts` (`term_path*`, the refusal). Repair on an
  install: publish again the elements with `parents` columns.

## Addendum 2026-12-26 — numbers, and the marks of a text area

- A number component of a term publishes its number. Stored as a JSON number it was dropped.
- The tag marks of a text area used as a term keep an address only for a record the run may read and
  publishes (WC-2026-12-24-diffusion-plain-text-values, addendum 2026-12-26).
- Gates: `test/unit/diffusion_ddo_hop_native.test.ts` (`dated_term`),
  `test/unit/diffusion_frontier_scope_native.test.ts` (LAW 6: a term that is a link, one rendered by
  the core reader, one that is a text area).
