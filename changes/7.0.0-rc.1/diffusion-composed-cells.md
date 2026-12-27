---
title: Published texts composed from several fields keep every field in every language.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
wc: WC-2026-12-24-diffusion-composed-cells
---
A published column that joins several fields could lose or mix some of them:

- a code without language beside a translated name was missing from the translated rows, and an untranslated
  language showed the code alone;
- the titles of a relations column (`parser_map::custom`) joined every translation: *"Ánfora, Amphora"*;
- a list of people composed as *name surname* and then merged came out as one entry, *"Ana Ruiz | Luis Gil, "*;
- when only one of several linked people had a translated name, the names of the others could be missing or stand
  beside the wrong surname;
- several links of which one had a version in a language showed only that one in its row;
- a text stored empty without a language could leave a row empty although the main language had one;
- a value that its parser left empty (an empty paragraph, the ancestors of a root term) was published unparsed.

Each language now shows every field: its own text, else the one without language, else the main language's. **Publish
again** the sections whose columns use `text_format`, `parser_map::custom`, `merge` or `parser_iri::flat`: the
published tables keep the old texts until then. See [diffusion parsers](./diffusion/parsers.md).
