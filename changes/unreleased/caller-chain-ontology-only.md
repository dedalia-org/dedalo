---
title: "Nested reads verify their position against the ontology, not an editing preset."
type: security
audience: developer
date: 2026-12-06
breaking: false
wc: WC-2026-12-06-caller-chain-ontology-only
---
A request that names where an element sits (`source.callers`) is now checked against the
section's ontology column map only, as documented. Before, an editing preset's nested column
could make such a request pass and serve that column to users without a grant on it. Lists
built from a preset still render; a nested request through a preset-only column falls back to
the element's own configuration.
