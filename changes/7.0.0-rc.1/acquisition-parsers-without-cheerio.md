---
title: The acquisition tools read auction and journal pages without cheerio, so a dependency audit no longer reports its css-what advisories.
type: changed
audience: admin
date: 2026-12-12
---
The numismatic and bibliographic acquisition tools used the `cheerio` library to read the pages they harvest. Its selector engine required an old `css-what` release with three published advisories and no fixed version that `cheerio` accepts, so a dependency audit of an installation kept reporting them. The tools now read pages with the same parser a browser uses (`parse5`) and current releases of the selector libraries, and `cheerio` is no longer installed. The tools' selectors are fixed in code, never taken from a page or a user, so the advisories were not reachable through them. What the tools extract is unchanged. The only difference is in badly broken markup: a raw `<` or `>` inside an attribute of a stored lot description is now written escaped, as the HTML standard requires.
