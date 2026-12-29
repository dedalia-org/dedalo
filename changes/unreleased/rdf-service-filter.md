---
title: An RDF property can use only the linking records that match a filter kept in the publication services
type: added
audience: developer
date: 2026-12-28
wc: WC-2026-12-28-rdf-relation-list-service-filter
---
An RDF definition that chose the linking records with a filter of the publication services (for example, a coin is linked to its type only when the type belongs to an allowed catalogue) stopped the whole RDF element. It is now written as `service_filter` on the step, and the element publishes. The definition used by v6 is still refused, and the message names the keys to use instead. See [Choosing the linking records of a property](./diffusion/diffusion_data_flow.md#choosing-the-linking-records-of-a-property).
