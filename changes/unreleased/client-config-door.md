---
title: "A request can no longer widen what an element reads by sending its own configuration."
type: security
audience: developer
date: 2026-12-05
breaking: false
wc: WC-2026-12-05-client-config-door
---
A read request may carry `source.properties`, which used to replace the element's configuration
from the ontology. It could add columns, filters and target sections the user was not
allowed to read. Now the server checks it against the ontology configuration, or against the
configuration a tool the user holds declares for that element. It may only change presentation
(view, styles, labels), page size, which columns show and in what order, and narrow the
target sections to readable ones. Any other change is refused with
`request.config_override_refused`. The application client already sends only allowed values.
API integrators who sent their own configuration must send the ontology's, or only those
allowed changes.
