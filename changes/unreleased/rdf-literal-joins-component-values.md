---
title: RDF texts include every value of a component, not only the first
type: fixed
audience: developer
date: 2026-12-28
wc: WC-2026-12-28-rdf-literal-joins-component-values
---
When a component held several values (for example, a mint with two names), a text built with `text_format` used only the first one. All of them are now published, separated by ` | `, as in v6: `MIB, Turiazu | Turiasu, 109/01a`. A property with no `text_format` separated them by a comma; it now uses the same ` | `. Publish the records again to correct the documents already published.
