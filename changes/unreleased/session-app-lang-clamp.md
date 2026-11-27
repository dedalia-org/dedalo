---
title: "An interface language this installation does not offer, left on an old session, is no longer used."
type: fixed
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-11-22-change-lang-declared-data-lang
---
A session saved before the interface-language check could still carry a language the
installation does not offer, and every page was then labelled in it. Such a session now gets the
language chosen on the login page, or the installation's default interface language; picking a
language from the menu works as before.
