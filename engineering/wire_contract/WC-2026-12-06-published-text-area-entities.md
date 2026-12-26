# WC-2026-12-06-published-text-area-entities — published text_area HTML keeps `& < > " '` encoded

- **Date:** 2026-12-06 (RC deep audit RCX-041, published half; lane W12).
- Code: `src/diffusion/resolve/default_value.ts` (`decodeHtmlEntities`), its two callers
  `src/diffusion/resolve/ddo_fns.ts` (`parseTagValueToHtml`, the `parse_tag_to_html` fn) and
  the `component_text_area` branch of `defaultPublicationValue`.
- Render half: WC-2026-11-30-tag-html-one-pass (tags render in one pass; unchanged here).

## Shape before

The publication value of a `component_text_area` went through PHP's `html_entity_decode` twin
over the WHOLE string (class.component_text_area.php :2441-2453), after the tag renderer. That
undid the SEC-028 attribute escaping and turned entity text into markup:

- a tag payload with a `"` (editor text nodes store it raw) published
  `data-data="" onload="alert(1)" b=""` — an attribute of the editor's choosing;
- stored text `&lt;img src=x onerror=alert(1)&gt;` published as a live `<img onerror>`;
- svg `data-data` carried the raw single-quoted locator (`{'section_tipo':…}`);
- a numeric reference above U+10FFFF threw a RangeError and aborted the publication.

## Shape after

The decode is markup-safe: every named or numeric reference whose character is one of
`& < > " '` keeps its entity as written; every other reference decodes as before (`&nbsp;` →
U+00A0, `&#225;` → `á`). An out-of-range numeric reference stays as written.

Byte changes in published values: an attribute or text that carried an encoded `& < > " '`
now publishes the entity, not the character — `data-data="[1,&quot;x&quot;]"`, svg
`data-data="{&#039;section_tipo&#039;:…}"`, `&lt;` stays `&lt;`. The value is HTML and is
rendered as HTML: the attribute value and the text a browser reads are the same characters;
only the markup the decode could create is gone. `'` stays encoded too, because the save
sanitizer keeps an attribute's original quoting (a decoded `&#39;` could end a single-quoted
attribute). Deliberate divergence from PHP; no frozen fixture pins these bytes.

Gates: `test/unit/published_text_area_entities_native.test.ts` (every payload family × raw /
named / numeric quote, HTMLRewriter: one renderer element, renderer attributes only; entity text
publishes as text through both decode sites; the decoder's kept set + range guard),
`test/unit/diffusion_ddo_fns.test.ts` (svg and SEC-028 expectations).

## Addendum 2026-12-06 — plain-text sinks (review fold)

The markup-safe decode is right for every sink that PUBLISHES HTML, and wrong for the sinks
that turn the value into PLAIN TEXT: an RDF literal (`rdf_graph` literal + `section_id`
triples: `stripTags` → `plainLiteral`, the serializer escapes) and the `parser_misc`
`mapCustom` strip_tags map. They published `Tom &amp; Jerry` where PHP (html_entity_decode,
THEN strip_tags) published `Tom & Jerry`.

- A component_text_area atom now carries `meta.markupSafe: true` (also carried through the
  parser item bridge as `ParserItem.markupSafe`).
- A plain-text sink completes the decode on a markupSafe value BEFORE its strip_tags —
  `decodeMarkupKeptEntities` (`src/diffusion/resolve/default_value.ts`) decodes exactly the five
  kept entities (`&amp; &lt; &gt; &quot; &#039;`, named or numeric); together with
  `decodeHtmlEntities` that is PHP's full decode, in PHP's order. Plain-text bytes are therefore
  PHP's: `<p>Tom &amp; Jerry &quot;Q&quot; &#233;</p>` → literal `Tom & Jerry "Q" é`; a
  decoded `&lt;b&gt;` is then removed by strip_tags exactly as PHP removed it.
- A value WITHOUT the marker (component_input_text and every other model) is never decoded by
  a sink — PHP never decoded it either.
- HTML sinks (the MariaDB/markdown columns, the svg/tag renderer) are unchanged: markup-safe.

Gate: `published_text_area_entities_native` §'PLAIN-TEXT sinks' (the atom keeps the entities and
is marked; `buildRdfRecordGraph` over a text_area literal publishes `Tom & Jerry "Q" é` with no
`&amp;`/`&lt;`; `mapCustom` decodes the marked item only; the two passes compose to a full
decode, the completion alone touches only the five). Mutants red: rdf completion off, mapCustom
completion off, bridge drops the marker.

## Addendum 2026-12-07 — resource_link IRIs and the sink census (fold review #2/#4)

- **resource_link IRIs decode too (deliberate).** `valueParts` feeds both the `section_id`
  literal and the `resource_link` IRI part, so a markupSafe value now builds its IRI from the
  DECODED text: stored `…?a=1&amp;b=2` → resource `…?a=1&b=2`. `&amp;` is the text_area's storage
  spelling, not part of the address the user wrote; `rdf_xml_serialiser` escapes `&` again
  inside `rdf:resource`. An unmarked value (input_text, iri, every other model) builds its IRI
  exactly as stored, as before.
- **"Every plain-text sink" is a census, not a claim.** Every `stripTags(` call in
  `src/diffusion` is registered as COMPLETES (rdf literal, rdf section_id, mapCustom — each with
  its outcome leg) or UNMARKED-ONLY (`parser_helper`'s column join: input_text only, never
  markupSafe); a new sink or a stale entry is red. Scope: `src/diffusion` only — `src/core`
  callers (tool translation/babel) are not publication sinks.

Gate: `published_text_area_entities_native` §resource_link leg (marked decoded, unmarked as
stored; red with valueParts reverted to the raw value) + §'plain-text sink census' (planted sink
red; comment controls).

## Addendum 2026-12-11 — PHP's strip_tags at every plain-text sink; every producer marks (RCY-245, RCY-248)

- **CORRECTION of the 2026-12-06 addendum.** "a decoded `&lt;b&gt;` is then removed by strip_tags
  exactly as PHP removed it" held for a TERMINATED pair only. The sinks stripped with the core
  `stripTags` (`<` up to the first `>`), which leaves an UNTERMINATED opener in place: stored text
  `&lt;img src=x onerror=alert(document.domain)//` (no `&gt;`) decoded to a live `<img … onerror=…`
  opener in the published plain-text value (a mapCustom map column, an rdf literal), closed by
  the consumer template's next `>`. PHP published `''` (its strip_tags drops everything from an
  unclosed `<` to the end). Every plain-text sink in `src/diffusion` (rdf literal, rdf section_id,
  mapCustom, parser_helper's input_text column join) now strips with `phpStripTags`
  (`src/diffusion/resolve/php_strip_tags.ts` — PHP's `php_strip_tags_ex` state machine: an
  unterminated tag is dropped to the end, `<` + whitespace stays text, quotes / nesting /
  `<!-- -->` / `<?…?>` handled). Bytes change only where PHP's and the core strip differed —
  i.e. back to PHP's.
- **CORRECTION: "A component_text_area atom now carries `meta.markupSafe: true`" held for ONE
  producer.** The fn door's `parse_tag_to_html` and `get_diffusion_v5_references_html` atoms
  (both `parseTagValueToHtml` = `decodeHtmlEntities` output) were unmarked, so an rdf literal or a
  mapCustom map over them published `Tom &amp; Jerry` (serialised `&amp;amp;`). Every producer now
  marks through ONE helper, `markupSafeMeta` (`default_value.ts`); the census now covers PRODUCERS:
  every `decodeHtmlEntities(` / `parseTagValueToHtml(` call in `src/diffusion` is registered with
  the leg proving its atom is marked.

Gate: `published_text_area_entities_native` §'plain-text sinks strip like PHP strip_tags' (the
state machine; mapCustom over the unterminated escaped opener publishes no `<`), §'every
decodeHtmlEntities PRODUCER marks its atoms' (both fns: marked atom, rdf literal and mapCustom
publish `Tom & Jerry "Q" é`; producer census), sink census (phpStripTags only; a bare
`stripTags(` in `src/diffusion` is red). Mutants red: mapCustom back on core stripTags (1),
producers unmarked (6).

## Addendum 2026-12-24 — a column can opt in to raw single quotes in the renderer's attributes

Owner decision: the encoded form (`&#039;`) stays the default and the only form of every existing
column; one install's public site reads `data-data` as text and needs `'`. The ddo of
`parse_tag_to_html` accepts `options: {"attribute_quotes": "raw"}`: `'` is written as itself in the
attributes this renderer builds. All of them are double-quoted, and `& < > "` stay escaped, so a
stored payload still cannot leave its attribute. `"encoded"` is the default; any other value refuses
the compile. Code: `component_text_area/tag_html.ts` (`rawSingleQuotes`, `escapeAttr`),
`src/diffusion/resolve/resolver.ts`. Gates: `published_text_area_entities_native` (every family ×
every breakout payload, raw), `diffusion_ddo_hop_native` (the refusal).

## Addendum 2026-12-24 (2) — a column can publish its entities as stored

Owner request (publication equal to the v6 one for numisdata29): v6 published `&nbsp;` where TS
publishes its character. The ddo of `parse_tag_to_html` accepts `options: {"entities": "stored"}`:
the decode pass is skipped, so every entity goes out as written; nothing becomes live that was not.
`"decoded"` is the default; any other value refuses the compile. Code:
`src/diffusion/resolve/ddo_fns.ts` (`storedEntities`). Gate: `diffusion_ddo_hop_native`
(`entities_stored`, `entities_decoded`).

**Addendum 2026-12-26:** with `entities: "stored"` a mark stored encoded is judged as a literal one:
WC-2026-12-24-diffusion-plain-text-values, addendum 2026-12-26.
