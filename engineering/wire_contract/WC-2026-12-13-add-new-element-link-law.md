# WC-2026-12-13-add-new-element-link-law — the '+' link is a relation insert (type, lang, monovalue, cap)

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-045, lane C1).
- **Decision:** REMEDIATION §0 rule 1 (class, not instance) — one relation normalizer.
- **Shape before:** `add_new_element` (save door, temporal door, children door,
  hierarchy root mint) appended a hand-built `{type: 'dd151', section_id,
  section_tipo, from_component_tipo}` — whatever the component's
  `config_relation.relation_type`, with no `lang` on a translatable relation, APPENDED
  on a monovalue model, and never judged against `properties.data_limit`. On the dd96
  indexation portals the link was invisible to every type-keyed reader
  (relation_index, the tree's indexation badge, the 'indexed' search) and unmatched by
  `delete_locator`'s type default and the replace's id adoption.
- **Shape after (TS):** the link goes through the ONE normalizer
  (`relations/save.ts` normalizeRelationInsert): `type` from the component
  (config_relation, else the model default), `type_rel` for
  component_relation_related, forced `from_component_tipo`, `lang` = the save's data
  lang on a translatable relation, int address, dedup over the held set. A monovalue
  model (`component_select`, …) REPLACES the held link (in its lang lane), as the save
  door's monovalue insert does. The cap is judged on the held set BEFORE the target
  record is created: a link that would grow the component past `data_limit` answers
  `relation.insert_refused` (400, `details.constraint: 'selection_limit'`) and creates
  no record. Gates 1–3 (target, project membership, selectability) are not re-asked:
  the target is minted by the door under its create rule.
- **Reason:** the client's '+' on an indexation portal must store the link every
  index reader looks for; a capped portal must not grow past its cap through '+' when
  insert/append already refuse it.
- **Data note:** links already stored as `dd151` by the old builder are TS-era data
  (v7 beta) — not migrated (owner rule: only PHP-era data needs support).
- **Gate reconciliation:** `test/unit/relation_link_law_native.test.ts` legs A–D. No
  parity fixture records an add_new_element on a non-dd151, capped, monovalue or
  translatable component → no fixture change.

## Addendum 2026-12-13 — review fold: monovalue lanes as the save door; a refused link throws

- MONOVALUE keeps other lang lanes only for a LANE-SLICED key (`isLangSlicedKey`, the save
  door's monovalue rule) — never a relation model today: a translatable `component_select`'s
  '+' replaces every held link (the earlier text "in its lang lane" was wrong: the kept
  other-lang link stayed element 0 and the new record was invisible).
- A link to the new record refused for any reason but a duplicate (an autoreference: the
  temporal sentinel host id equal to a self-targeting portal's fresh id) answers
  `internal.invariant` and the save's transaction drops the record — never a silently
  unlinked record.
- OPEN (shared with the save door's monovalue insert): the replaced link's paired frames are
  not cascaded.

## Addendum 2026-12-17 — the temporal host is never an autoreference address; its creates are one transaction (RCZ-103)

- The previous addendum's "the save's transaction drops the record" did not hold on the TEMPORAL
  door: it ran outside any transaction, so an autoreference refusal (a self-targeting portal of
  an EMPTY section: the fresh id equals the sentinel host id 1) answered 500 with X/1 committed
  and unlinked, and a batch refused after its first create kept that create.
- The temporal host's id is a sentinel, never a record: `RelationInsertContext.hostIsTemporal`
  skips the autoreference drop on BOTH temporal judgements (the picked set, `confineTemporalPicks`;
  the '+' link, `applyAddNewElement({temporalHost: true})`). Wire changes: the '+' on such a
  portal answers 200 and links the new record; a pick of the section's record 1 on a
  self-targeting temporal portal is KEPT (it was silently dropped).
- Every `add_new_element` of one temporal save runs in ONE transaction
  (`applyTemporalAddNewElements`): a later refusal rolls back every record the batch created.
  The scratch persist stays after the commit (it swallows its own failure).
- **Gate reconciliation:** `test/unit/temporal_add_new_element_tx_native.test.ts` legs 1–3. No
  parity fixture records a temporal save on a self-targeting portal → no fixture change.

## Addendum 2026-12-18 — links made by an import tool carry the component's type (RCZ-056)

- `tool_import_rdf` (every link and intermediate), `tool_numisdata_acquisition` (an auction's
  company, a lot's auction, a lot's type) and `tool_bibliography_acquisition` (series, fixed
  terms, authors) stored every link as `type: 'dd151'`. Now they send the address and the save
  door stamps the type the component declares (`config_relation.relation_type`, else `dd151`).
- A stored `dd151` on a field that declares another type is not rewritten.
- The MCP tools' half is WC-2026-12-18-mcp-tool-door item 4.
- **Gates:** `test/unit/mcp_link_type_native.test.ts`,
  `tool_numisdata_acquisition_commit_native.test.ts`,
  `tool_bibliography_acquisition_commit_native.test.ts`. No parity fixture records these writes.

## Addendum 2026-12-24 — the replaced link's frames are released (RDA-1504)

The OPEN line of the first addendum is closed since RCZ-092: a link that "+" (or a single-value insert) replaces
releases its paired frames in the same transaction, as a remove does, under the slot's delete policy. Gate:
`dataframe_delete_policy_native` ("a monovalue add_new_element replaces the stored items and releases them").
