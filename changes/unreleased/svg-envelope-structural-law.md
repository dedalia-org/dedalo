---
title: Image drawings are checked by their structure before they are saved.
type: security
audience: admin
date: 2026-12-11
---
The drawing layer saved over an image (its SVG overlay) is now read as XML before it is written: anything other than drawing markup — a script in any namespace, an HTML element, an event handler, a disguised `javascript:` link — refuses the save, where before only some spellings were caught. On Apache without `mod_headers`, the drawing overlays are no longer served at all (images show without their drawing) until `mod_headers` is enabled, because they could not be served with their protective headers.
