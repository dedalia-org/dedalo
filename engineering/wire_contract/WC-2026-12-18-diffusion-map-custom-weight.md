# WC-2026-12-18-diffusion-map-custom-weight — `parser_map::custom` output is limited to its column's storage limit; past it the record is held back

- **Date:** 2026-12-18 (Phase C re-audit, Z6: RCZ-179, owner ruling 2026-12-18).
- **Code:**
  - `src/diffusion/parsers/parser_misc.ts`: `mapCustom` → `interpolateTemplateField`, which
    charges each part through `fieldOutputCharge`.
  - `src/diffusion/parsers/types.ts`: `ParserContext.fieldOutputMaxBytes` and
    `MEDIUMTEXT_STORAGE_BYTES`.
  - `src/diffusion/targets/mariadb/sql_generator.ts`: `columnStorageBytes`.
  - `src/diffusion/resolve/resolver.ts`: `fieldOutputMaxBytes`, which the resolver hands to each
    field's transform.

CLASS: a parser output that grows multiplicatively with record data, with no weight bound. In v6 a
placeholder with ONE value is broadcast into every index of a multi-valued sibling, so the output
is repeatCount × |value|. One record (a long surname, thousands of names) made the runner build
gigabytes. The child was OOM-killed, and every resume repeated the same batch.

## Shape before → after

| Site | Before | After |
|---|---|---|
| broadcast semantics | v6 | unchanged (parity) |
| a field whose mapped value fits its column | published | unchanged |
| a field whose mapped value is under the ceiling but past the column's REAL limit (a VARCHAR(n) value of more than n characters but at most 4n bytes; a value whose JSON encoding, which the charge does not count, passes a TEXT column) | MariaDB strict refused the row: `diffusion.value_rejected`, which failed the batch's write | unchanged: the ceiling is an AMPLIFICATION bound in UTF-8 bytes (an upper bound on what the column could store), not the column's own check |
| a field whose mapped value is past the ceiling | built whole. Then MariaDB strict refused the row, a `diffusion.value_rejected` that failed the batch's write; or, past memory, the runner was killed | refused while it is being built, with `diffusion.value_rejected` (public): "parser_map::custom: the mapped value would pass <N> bytes, its target column's storage limit …". It is a FIELD failure, so the record is HELD BACK (RCY-091): no row written, previous publication kept, the failure line in the job's errors, retried by the next run. The rest of the batch publishes. |

**The ceiling, from one source** (sql_generator.ts `TEXT_STORAGE_BYTES` / `columnStorageBytes`):
- for an element publishing into MariaDB (`sql`, `socrata`), the field's column storage limit:
  TEXT 65 535 bytes, MEDIUMTEXT 16 777 215 bytes, VARCHAR(n) 4n bytes;
- otherwise (other formats, or a column type with no text limit), `MEDIUMTEXT_STORAGE_BYTES`
  (16 777 215 bytes), the widest text column the SQL writer declares.

What is charged: each interpolated part (UTF-8 bytes) and each `', '` join, as it is built. The
template literals (`table: "publications"`) and the object/JSON wrapping are not charged. So the
ceiling stops the multiplication: it is not an exact fit check. A value between the column's real
limit and the ceiling is refused by MariaDB at write time, as before. Gate row: a 20-character ASCII
value under a VARCHAR(10) ceiling (40 bytes) is NOT refused by the parser.

**Amended 2026-12-23 (RDA-403, RDA-504):** the same tally (`parsers/field_output_charge.ts`) now charges
`parser_text::text_format` (each formatted row, both modes) and the reference inliner
`get_diffusion_v5_references_html` (each inlined tag); both multiply one stored value. Same ceiling, same
refusal. Gates: `diffusion_map_custom_weight_native`, `diffusion_reference_inline`.

**Amended 2026-12-23 (RDA-613):** those two charge PER LANGUAGE (`fieldOutputCharges`). Each language is its own
cell with its own limit; one tally over all of them refused a translated text that fits in each. The custom
map emits one cell, so its tally is unchanged.

**Amended 2026-12-24 (RDA-888, RDA-1680, WC-2026-12-24-diffusion-composed-cells):** the custom map now emits one
value per language and charges each on its own. Grouped `text_format` charges the separators its text holds.

## Gates

`test/unit/diffusion_map_custom_weight_native.test.ts`:
- the exact boundary at the ceiling and one byte under it;
- the broadcast (parity);
- the default ceiling stopping a 2 000 × 100 KB amplification;
- UTF-8 bytes, not characters;
- the column table;
- through `resolvePublication` (scratch TLD zzmapw, torn down after): a VARCHAR(10) field holds
  back a 41-byte value with the 40-byte limit named, and a short value publishes.

Mutants red: no charge, no separator charge, characters instead of bytes, the resolver not handing
over the ceiling, no column ceiling, VARCHAR counted in characters, no broadcast.

## Fixture interaction

None: no frozen fixture carries a mapped value past its column's storage limit.
