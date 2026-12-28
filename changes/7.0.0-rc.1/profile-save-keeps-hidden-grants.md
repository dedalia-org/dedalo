---
title: Saving a user profile keeps the permissions the form cannot show.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Permissions on denied areas, excluded fields or ontologies that are not installed have no row in the profile form. Saving any other change of the profile deleted them, so removing an area from the deny list did not bring its access back. They are now kept as they were.
