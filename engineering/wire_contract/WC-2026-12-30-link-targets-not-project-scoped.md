# WC-2026-12-30-link-targets-not-project-scoped — a link always resolves and offers its targets, whatever project they are in

- **Date:** 2026-12-30.
- **Decision:** owner. Whoever can use a link sees the data it shows and can search and set any target of it.
  Projects decide which records a user may OPEN and EDIT, never which ones a link shows or offers. One rule for
  every link: portal, autocomplete, select, radio, check box, any relation component, and the thesaurus tree
  opened to pick a value.
- **`dd478` is a hard removal** (owner, same date): a record a user's own list (`component_filter_records`) leaves
  out is never shown, searched, picked or exported through a link, administrators included. v6 ignored the list in
  the autocomplete search; that was an error of v6.
- **Reverses:** C6 for targets of another project (`WC-2026-11-13-datalist-labels-restricted-and-dynamic-filter`),
  the projects filter of option lists (`WC-2026-11-12-datalist-principal-record-scope`), the record scope of relation
  cells and tree terms (`WC-2026-12-23-relation-cell-targets`), the refusal of a displayed path into the target in an
  export (`WC-2026-11-09-export-relation-display`), and the projects predicate of a search hop on a field its link
  shows (`WC-2026-08-28-search-path-acl-every-hop`). Everything else of those entries stands.

## Shape before (TS)

A regular user opened a portal and read `(restricted)` in place of a nested value whose record was in another
project. The portal search and the option lists left those records out, so they could not be set. A record removed
by the user's `dd478` list was still shown in a portal.

## Shape after (TS)

"Shows" means the `show` map of the link's config. A field the config names only to hide, filter or sort by is not
shown: it never opens a record of another project to a free search, a count, a sort or an export.

1. **Labels, cells, option lists, tree labels.** The real value, whatever the project. `restricted` is left for a
   target the reader's `dd478` list withholds, and for a stored value in a section the component does not name. A
   stored value outside the record's `fixed_filter` keeps its real label: the edit `datalist` ends with it.
2. **Link search, rows and count** (`security/link_search.ts`, the one door of both). Not limited by projects when
   the server verifies the link and the whole request stays within it. Columns and free filters: fields of its `show`,
   `search` or `choose` map. Order: `show` or `choose`, or the order it declares. Any other field: only the
   `fixed_filter` clause the server itself resolved, unchanged, or a checked `filter_by_list` box (`format: 'relation'`,
   one step, a record that list offers this user). `source.properties` may carry presentation keys only. Reading the component is enough (a reader uses it to choose a filter value). A request that steps outside
   is not refused: it runs limited by projects, as before. The rows of such a search carry no `config_state`.
3. **Search through a link.** A filter or order hop reads a record of another project only for a field the hop's
   component shows. Any other field stays limited by projects.
4. **Picked values.** The values of a search panel (`resolve_data`) and of an unsaved form resolve for the sections
   the component is configured to target.
5. **Portal entries.** `target_openable: false` on an entry of an edit read when this user may not open its target;
   absent otherwise. It is on the entries of a portal, of a dataframe and of a select; never on an option of a
   `datalist`, which is shared between users. The client draws no pencil there. `existence_only: true` on an entry whose target the reader's
   `dd478` list withholds, with no content at any depth; the entry stays, so a save does not lose the link. Neither
   key is stored (`READ_TIME_LOCATOR_KEYS`, `concepts/locator.ts`).
6. **A field only the client named.** A `show.ddo_map` that adds to a link a field its own config (or the section's
   own map) does not show gets that field only for targets inside the caller's record scope. This was open before.
7. **Save.** Setting a target of another project is accepted, as it was. A new link to a record the user's `dd478`
   list withholds is refused with `relation.insert_refused`, `constraint: 'record_not_listed'`. The list alone
   decides, so the refusal does not say whether the record exists.
   A search BY the address of a withheld record finds the caller's own records that store that link: the address is
   already served there (`existence_only`), nothing of the record is.
8. **Export.** A path through a link exports the fields the link shows for a target of another project. A target the
   user's `dd478` list withholds exports as the `restricted` label. Fields the link does not show are refused as before.
9. **Thesaurus tree opened to pick a value.** In a picker the server verifies (as before: a component the user may
   write), the roots, nodes, children and search hits of the link's target sections are not limited by projects. A
   search is lifted only on the term and the fields the link names. A node the user sees only through the link carries
   what the link shows, and `permissions_button_new` / `permissions_button_delete` 0. The plain tree and every change
   made in a tree keep the full rule.

## Unchanged

Opening, editing and saving into the target record; section lists and searches of the target section itself, also when
a portal's link button opens that list as a picker (owner decision, as v6: it shows every column of the section, not only
what the link shows; the portal search finds the other projects' records);
component and section grants; who may be found in the Users section; the owner of a private search preset; inverse
relations; publication; the project limit of the option labels sent to an external vision model; `dedalo_raw`; the
files of an export's media ZIP; the never-egress list of the assistant and of MCP, which still judges the target's own
section (both read as the user, so they now receive the link values that user sees). `skip_projects_filter` is still never accepted from a client.

## Gates

`link_targets_acceptance_native`, `link_targets_limits_native`, `link_search_native`, `link_lift_slots_native`, `portal_link_targets_native`,
`export_link_reach_native`, `tree_picker_link_reach_native`, `identify_vocabulary_reach_native`, `datalist_projects_scope_native`,
`client_portal_target_open`.

**Fixture interaction (DEC-14b):** none; no fixture was edited (the frozen reads ran as an administrator).
