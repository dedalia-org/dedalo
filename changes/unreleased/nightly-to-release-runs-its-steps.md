---
title: An update from a developer build to the release it names runs the data and ontology steps of that release.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-nightly-owes-its-release-steps
---
A move such as `7.1.0-dev` to `7.1.0` skipped those steps and still ended as confirmed. An update to a developer build no longer runs a data step either: that step waits for the release. The last check of an update also compares the database with the data version the new code works on.
