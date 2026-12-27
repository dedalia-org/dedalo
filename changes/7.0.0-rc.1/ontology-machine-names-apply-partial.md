---
title: Applying ontology machine names keeps the ontology tables in step when the run is stopped.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-04-ontology-machine-names
---
When a restart stopped the run half-way, the ontologies already converted were not rebuilt, so the application kept reading the old names and the next run did not notice. Each ontology is now rebuilt as soon as its records are converted, and the one the run was stopped in is rebuilt too. A rebuild that ends with errors is counted in the report instead of passing as done.
