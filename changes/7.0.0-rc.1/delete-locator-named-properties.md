---
title: `delete_locator` accepts only real link properties to compare.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-10-01-delete-locator-write-door
---
A misspelled name in `ar_properties` matched every link, and the call removed them all. The names must now be properties of a link, at least one of them present in the locator sent; anything else is refused with `request.invalid_options`.
