---
title: RDF publication follows links only as deep as the configured resolution levels.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-rdf-link-depth-bound
---
An RDF element whose class links to itself (a person's related persons, a term's related terms) copied the whole chain of linked records into every published document, however deep it went, and such a run could occupy a publication runner for hours. Linked records are now followed only as many steps as `DEDALO_DIFFUSION_RESOLVE_LEVELS` (or the run's *levels*) allows — the limit that already applied to how many records each link adds. The steps are counted along the shortest way from the published record, so which linked records a document holds no longer depends on the order their references are stored in. A link is examined over at most its limit plus 1 000 skipped references and one document holds at most 10 000 linked records; reaching either is reported in the run report. Both limits are settings: `DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING` and `DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING`.
