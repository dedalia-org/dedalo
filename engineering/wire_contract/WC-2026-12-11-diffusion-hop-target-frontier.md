# WC-2026-12-11-diffusion-hop-target-frontier — a relation hop never publishes a record its run may not read

- **Date:** 2026-12-11 (RC deep audit RCY-242 / RCX-197; lane C6-RESOLVE).
- Code: `src/diffusion/resolve/resolver.ts` (`frontierTargetAllowed` — the former
  `rdfLinkFrontierAllowed`, now shared and memoized per run; `resolveHop`; `ancestorChainOf`).

## Shape before (previous TS)

DIFF-C applied the two frontier keys (section grant, record scope) to records QUEUED for their own
publication and to rdf-inlined records only. The values a relation hop projects INTO ITS OWNER'S
row — a portal target's child columns, its term, its ancestors' terms — were read with no
principal: a project-scoped editor diffusing their record A/12 published the content of B/7 in a
project they cannot read, through the column that walks A's portal.

## Shape after (TS)

For a run with a principal that is not a global admin, every hop target (and every ancestor an
`add_parents` chain walks) passes the same two keys before it is read. A refused target
contributes NOTHING to the owner's row — no child value, no fallback locator (a later parser
would resolve it to the target's term), no frontier queueing — and leaves one
`[frontier] REFUSED … door diffusion.frontier` ledger line per target per run. The owner record
still publishes. Global-admin and principal-less (internal) runs: unchanged, byte-identical.

## Reason

The public tier must never carry what the run's principal cannot read; the frontier law covered
the rows a run emits but not the values it copies from one record into another.

## Gate reconciliation

`test/unit/diffusion_frontier_scope_native.test.ts` LAW 4 (scoped principal, no grant on the
linked section: the owner's portal columns are empty where the admin run's are not; refusal
ledgered). Mutant (hop check removed) → red.

## Addendum 2026-12-11 (review-diff) — every reached target, the carve-outs named

The iconography hop fn returned before the hop check: its SCENES and their TERMS (joined into the
owner's column) now pass the same two keys, and so do the iri dd560 label-frame targets (their
label is published as the iri title, row and rdf alike) — a refused one yields nothing and is
never loaded. The ancestor guard moved into `buildAncestorChain` (ancestorChainOf wires it).
The producers that still read another record without the frontier are named next to the code
(`FN_PRODUCER_FRONTIER`, reach `ungated`, each with its reason: parse_tag_to_html and
get_diffusion_v5_references_html — the svg glyph media path; map_parent_to_norder — the owner's
ordinal; component_info — widget-scoped). Gates: `diffusion_frontier_scope_native` LAW 5
(iconography, scoped principal: admin publishes the scene terms, scoped publishes nothing,
refusal ledgered); `diffusion_reached_target_frontier` (ancestor dropped before its read; iri frame
never loaded; producer census derived from the resolver source, `ungated` set pinned
shrink-only). Mutants: each guard removed → red.

## Addendum 2026-12-11 (review-diff round 2) — term labels, address-less terms, the wiring gated

An iconography term's LABEL may itself cross into other records (a section_map term naming a
relation): that read now carries the run's frontier (`runCellFrontier` — every crossing is a
reached target, every implicit child asked of the component key), so a record the principal
cannot read lends the label nothing. A term with no record ADDRESS (a non-string section_tipo, a
section_id that is neither number nor string) cannot be asked of the frontier and is now DROPPED —
it used to be admitted unasked (fail-open; its label read could answer a cached readable term).
Divergence: v6 rendered such a term as an empty slot of the join; it is now absent. The ancestor
and iri-frame PRODUCTION wiring is gated end to end (not only the builders). Gates:
`diffusion_frontier_scope_native` LAW 5 (own `zzdfr` term records: an ungranted term; an
address-less term; a term whose label crosses into an ungranted record — admin publishes, scoped
publishes nothing, refusal names the reached section) and LAW 6 (ancestor chain: the hidden parent
dropped, the readable child kept; iri frame: the hidden label never the title, the iri kept).
`diffusion_reached_target_frontier`: every `frontier` producer names its gate (checked to exist);
every `own` component fn is RUN on an in-memory owner with only its pure env seams and is
unchanged by a foreign locator. Mutants: label read unarmed, address-less term admitted, term
guard removed, ancestor wiring open, iri wiring open, own fn touching a record seam / reading a
foreign locator, frontier gate unnamed / stale → each red.

## Addendum 2026-12-11 (review-diff round 3) — the address-less drop holds for every principal

The address-less term drop is not a scoped-only narrowing: it changes the published cell for a
global-admin / internal run too. A term whose section_tipo is not a string, or whose section_id is
neither number nor string, used to publish an EMPTY slot of the join ('A, , B'); a term whose
section_tipo is the EMPTY STRING used to be asked of the frontier (admitted for an admin) and
published the locator-string fallback '_<id>' ('A, _5, B'). All three are now absent ('A, B').
Gate: `diffusion_frontier_scope_native` LAW 5 (b) — an ADMIN run over a valid term next to an
array id, a '' section_tipo and a missing section_tipo publishes the valid term alone. LAW 5 (d)
gates the component key of a crossing label on its own: the hidden record readable (section
grant), its implicit name component ungranted → nothing published, no record refusal. Mutants: ''
admitted / implicit children opened → red.

## Addendum 2026-12-13 — parse_tag_to_html and v5 references pass the frontier

The two `ungated` text producers are now `frontier` (the pin in `diffusion_reached_target_frontier`
shrinks to `component_info`, `map_parent_to_norder`). `ComponentFnEnv.targetAllowed`
(componentFnEnvOf → frontierTargetAllowed) is handed to the core svg renderer
(`renderTagsWithResolvedSvg(…, reachable)`, via `parseTagValueToHtml`): an svg tag whose glyph
RECORD the run's principal may not read is never read (its `additional_path` shapes the URL) and
renders `src=""`, asked BEFORE the run memo. `get_diffusion_v5_references_html`: a stored
reference locator whose target is refused is WITHHELD — its in/out tags are published with EMPTY
data (`-data::data`), also overwriting data a legacy stored tag still carried inline; an allowed
one is inlined as before. Wire change for a project-scoped publisher only (a global admin and a
run with no principal: byte-identical). The svg tag's own `data-data` attribute is the owner's
stored text and is unchanged. Gate: `diffusion_reached_target_frontier` "parse_tag_to_html + v5
references" (refused: resolver never called, memo empty, `src=""`, no target address in the v5
text even from legacy inline data; allowed control) + "componentFnEnvOf binds targetAllowed".
Mutants: core hook off, parse_tag_to_html unhooked, v5 unfiltered, withheld not blanked, env
unbound → each red.

## Addendum 2026-12-13 (2) — a refused target's ADDRESS is blanked in both producers (owner)

Owner decision ("Blank in both"): on the frontier-gated (public) tier a tag whose data payload
names a record the run may not reach keeps the tag and renders `data-data=""` in plain
`parse_tag_to_html` too, not only in the v5 references path: an svg glyph locator, a reference
carrying legacy inline data, a person, a note (`tag_html.ts` `withheldPayloads`: a first render
pass collects the address payloads the render meets — one scanner, one precedence — each
locator in a payload is asked through the same `reachable` hook, one refusal withholds it). The
previous addendum's "the svg tag's own `data-data` … is unchanged" no longer holds. Served
audience (no hook), a global admin and a run with no principal: byte-identical. Gate:
`diffusion_reached_target_frontier` "parse_tag_to_html + v5 references" — refused: no address
(zzrtf20/22/26/28) in either producer's text, every tag kept; allowed control: every address
present. Mutants: hook unwired, person/note, reference, svg — 1 red each.
- **Review fold (same day):** a non-empty address payload that cannot be asked (unparseable,
  an entry without a usable section_tipo/section_id) FAILS CLOSED — withheld on the gated tier;
  stored entity-encoded quotes (`&#39;` `&apos;` `&quot;`) are decoded before the parse; a text
  without an address-family head skips the collect pass. Gate: `tag_html_one_pass_native` "a
  refused target ADDRESS is blanked…" (mixed allowed+refused array, entity-encoded payloads,
  fail-closed shapes, empty payload not asked, no-address text byte-identical). Mutants: fail
  open 1, entity decode off 1, first locator only 1.

## Addendum 2026-12-13 (3) — every public text sink (owner: "Yes, every public sink")

- **Shape before:** the address blanking ran only in the two tag producers (parse_tag_to_html,
  get_diffusion_v5_references_html). A component_text_area published with NO tag fn (the
  default value path: a column, an rdf literal, an rdf subject var, an iri frame label)
  published the stored text raw — a refused target's svg locator, reference legacy inline data,
  person / note payload reached the public tier.
- **Shape after:** ONE door, `default_value.ts` `publicPublicationValue`: every text_area value
  of a public sink passes core `withholdRefusedTagAddresses` (tag_html.ts, MARK mode of the same
  scanner + the same withheldPayloads decision as the render): each svg / reference open AND
  close / person / note mark whose payload names a refused record — or cannot be asked — is
  re-emitted as `…-data::data]`, the mark kept, every other byte as stored. Every other model is
  defaultPublicationValue verbatim; an allowed run (admin, no principal, readable targets) is
  byte-identical. defaultPublicationValue is called in `src/` only by the door.
- **Gates:** `diffusion_reached_target_frontier` "every public text sink …" (refused: exact text,
  marks kept with empty data, every target asked; allowed control = the ungated value; another
  model untouched) and "every public text sink — census …" (static: defaultPublicationValue
  callers in src/ = the door only; outcome: every component fn of the dispatch run on a refused
  text_area holding every address mark publishes none). Mutants: door no-op 1, rdf sink bypass
  1, reference close verbatim 1, person/note verbatim 3.
- **Review round 2 fold (same day):** the door gates EVERY string of a text_area value (a
  legacy / imported item that is an object or array — F3) and keys on the CANONICAL model (an
  alias — component_html_text, component_input_text_large — F2; today an alias descriptor stores
  no column, so it publishes nothing: defence). parse_tag_to_html's decoded output passes the
  raw-text door too, so a mark stored ENCODED (`&#91;…&#93;`) that the decode makes live is
  blanked as on the default path (F4). Census: ANY reference to defaultPublicationValue outside
  the door is red (aliased imports, value aliases, re-exports — F7); the fns that throw in the
  census env are pinned (FN_CENSUS_THROWERS, empty). Gates: `diffusion_reached_target_frontier`
  (alias + object legs in "every public text sink …", "review round 2 F4 …"). Mutants: non-string
  ungated 1, no post-decode pass 1. OPEN (closed below): the mark scanner's `.` refused `\r` /
  U+2028 / U+2029 in a payload while PHP PCRE consumers refuse only `\n`.

## Addendum 2026-12-13 — a payload holding `\r` / U+2028 / U+2029 is a mark (owner: "match PHP: only \n ends")

- **Shape before (TS):** such a mark was no mark to the scanner, so the door published it as
  stored text with its address — while a PHP front-end reading the published text parses it as
  a live tag (PCRE `.` refuses `\n` alone).
- **Shape after:** the one payload grammar refuses `\n` only (`WC-2026-11-30-tag-html-one-pass`
  addendum of the same day). The door sees the mark: refused → kept with its data emptied; a
  payload that is no readable locator cannot be checked and is emptied even when the run could
  read its target — U+2028 / U+2029 BETWEEN JSON tokens are no JSON whitespace (inside a JSON
  string they are legal: such a locator is read, asked, and published as stored when allowed);
  `\r` is JSON whitespace — a locator, published as stored when allowed. A payload holding `\n` is still no mark, to PHP
  and here alike.
- **Gate:** `diffusion_reached_target_frontier` ("owner 2026-12-13 … only \n ends": door +
  parse_tag_to_html, refused and allowed, a U+2028 / U+2029 inside a JSON string read and asked,
  `\n` control). Mutant: the old terminator set in
  `tr_mark_scan.ts` → red (38 tests across this gate and `tr_mark_scan_native`).

## Addendum 2026-12-13 (4) — a link to an UNPUBLISHED record is dropped too (owner: "Drop the link", RCY-063)

- **Shape before:** the blanking above asked only the run's frontier (may the run's principal
  read the target?). A global-admin run, a run with no principal, or a scoped run that could read
  the target published every address mark as stored, even when the target record itself was
  unpublished: the svg glyph's `image_id` / `additional_path` path, a reference's legacy inline
  data, a person / note payload of a record the public site never shows.
- **Shape after:** every public text sink asks ONE verdict, resolver `textLinkVerdictOf`:
  the frontier (unchanged, asked first) AND the target is published, by the run's own rule in
  its order. A run with `skipPublicationStateCheck` keeps every link. Otherwise the table node's
  `is_publishable` override decides the whole section, and failing that the record's own
  component_publication flag (`isRecordPublishable`). A record that does not exist, or an id
  that is no record address, is not published (fail closed). An unpublished target is blanked
  exactly like a refused one: the mark is kept, its data emptied, the svg glyph `src=""`. The
  sinks:
  - `componentFnEnvOf.targetAllowed` (parse_tag_to_html, get_diffusion_v5_references_html);
  - the value step's `publicPublicationValue`;
  - the iri label frame TEXT (`IriFrameLabelDeps.textAllowed`; the frame TARGET itself is still
    asked of the frontier alone, as a reached record);
  - the rdf subject IRI (`RdfGraphEnv.textLinkAllowed`; an rdf link's inlining keeps
    `linkAllowed` + its own publishable check).
- **Unchanged:** the relation hops' own unpublishable-locator skip (chain_processor parity), the
  served audience (no hook).
- **Gate:** `test/unit/diffusion_text_link_published.test.ts`:
  - verdict: flag yes/no/none, missing, non-address, both overrides beating the flag, skip, and
    a frontier refusal winning;
  - sinks: componentFnEnvOf + rdfGraphEnvOf blank a person mark to an unpublished record and keep
    the published control;
  - census: every `publicPublicationValue` call passes a text-link verdict.

  Mutants red: publication half dropped (2), fn env / rdf / value step / iri text wired to the
  bare frontier (1 each), missing record published (1), override ignored (1), skip ignored (1).
  `diffusion_reached_target_frontier`'s componentFnEnvOf leg now pins both sections publishable,
  so the frontier alone decides there.

## Addendum 2026-12-13 (5): RCY-063 review fold

- The iri label TEXT sink is gated by its outcome. The deps are built by the exported
  `iriFrameLabelDepsOf(ctx)`, and the sink leg of `diffusion_text_link_published` blanks an
  unpublished person mark through it. Mutant (text judged by frontier only): red.
- The census reads EVERY file under `src/diffusion`, and checks that every place filling
  `textAllowed`, `textLinkAllowed` or `targetAllowed` fills it with `textLinkVerdictOf(ctx)`.
- OPEN, not wire:
  - Liveness. A text's links are judged when the LINKING record is published. A later
    publish-state change of the target does not re-diffuse its referrers, and the hop walk has
    the same property.
  - A field-level `is_publishable` override is honoured by hops but not by text links.

## Addendum 2026-12-23 (RDA-150/205) — a payload that cannot be judged is withheld

- A `draw`, `geo`, `page`, `index` or `lang` mark is judged when its payload names a record. One that spells
  `section_tipo` / `section_id` and does not parse is now withheld (`-data::data]`); it was published as stored. A
  damaged payload that names no record stays, as the author's own data.
- The HTML render judges the marks it renders. A mark opened inside an HTML attribute hid the next one from the check
  and its refused address was published. A payload the check did not meet is withheld.
- Gate: `sec7_s3_wave9_client_xss_native` (one leg each, with a reachable-target control).
