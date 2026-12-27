---
title: Published XML and RDF files are always well-formed XML.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-diffusion-xml-rdf-well-formed
---
A control character pasted into a field (a vertical tab from a word processor, for example) used to be copied into the published XML and RDF files, and every XML reader then refused the whole file and the merged feed. Such characters are now published as the replacement character `�`. The merged XML document of a publication that spans two sections no longer repeats the `<?xml …?>` declaration in the middle of the file. In that merged document, a record of the second section that has a field named like the first section's table (a type's `coins` field in a coins publication) is no longer cut down to that one field: all its fields are kept.
