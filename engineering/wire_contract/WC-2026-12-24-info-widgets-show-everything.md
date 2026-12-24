# WC-2026-12-24-info-widgets-show-everything — an info widget shows its whole set to whoever may read the component_info

**Adopted:** 2026-12-24 (owner ruling E-1) · **Area:** every `component_info` widget

## Shape before (TS)

Some widgets narrowed what they showed by the reader's projects and section grants:

- `get_coins_by_period` left out the coins, and named no term, outside the reader's records (never released);
- `descriptors` and `media_icons` showed `restricted` for a recording or a term outside them (never released);
- the option list of `state` (its labels) was the one the reader's grants gave.

A total was therefore another number for each reader, and an editor with no access to a thesaurus tree
could not see the terms of the record in front of them.

## Shape after (TS)

A widget is a statement about the whole set it reads. Whoever may read the host record and the
`component_info` gets every value, term and total, the same as an administrator, in the record, in the
lists and in an export (`WC-2026-11-13-calculation-total-records-no-frontier` said it for the calculations).

- `computeInfoWidgets`, `computeInfoWidgetsParsed`, `computeInfoOutputs`, `computeInfoDataList` and
  `get_widget_data` compute with no ambient reader (`widgets/registry.ts` `withNoReader`), so no leaf below
  can narrow by the request's principal.
- `WidgetContext.principal` decides one thing: which TOOLS `media_icons` offers. A tool asks its own permission.

Unchanged:

- the door's question: may this reader read the host record and the component_info;
- a PUBLICATION leaves out the linked records outside the scope of the account it runs as
  (`WidgetContext.publishedAs`, `linkedRecordShown` in `widgets/grid.ts`): `descriptors` drops the row, `media_icons`
  keeps the id with no time code, `get_coins_by_period` drops the coin, or counts it under `?` when only its
  term is out of reach;
- the gate of outside AI models.

## Gates

`info_widget_native` "EVERY widget gives a reader without any grant or project what it gives an
administrator (E-1)" (and `info_widget_ports` for the two widgets it does not host), plus the publication
legs of the coins and oral history cases; `diffusion_info_live_native` (the run account is `publishedAs`).

**Fixture interaction (DEC-14b):** none.
