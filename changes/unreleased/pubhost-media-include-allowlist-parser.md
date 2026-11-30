---
title: The publication host's nginx media include is checked by an allowlist parser that fails closed.
type: security
audience: admin
date: 2026-11-30
---
The publication agent refuses every directive outside a closed list before root's `nginx -t` and the nginx master read the media include the work system pushes. Its reader cut one token differently from nginx: a `${` ran to the next `}`, across `;` and line breaks, so a whole directive (`access_log`, `error_log`, `include`, an `alias` outside the media root) could ride inside what the check took for one word and reach root. The check now accepts a token only in a shape nginx cuts the same way, a statement only when its first word is a listed directive, and its arguments only in that directive's own grammar (`if` is the file test under the media root and nothing else). A `${` that is not a whole `${name}`, a `\` before a separator, a quote inside a word, a control or non-ASCII byte outside a comment and anything else not positively recognised are refused before a byte is written. In an Apache include, a value that starts with a single quote is refused for the same reason. Every include the engine renders passes unchanged; an include edited by hand to carry another directive is refused where it was accepted.
