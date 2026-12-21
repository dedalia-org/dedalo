---
title: A link in an assistant or site-builder message can no longer carry the message's own formatting into its address.
type: security
audience: user
date: 2026-12-20
breaking: false
---
The assistant chat and the site builder turn markdown into HTML. A link whose address held inline code, bold or italic markers (`[a](https://x/`y`)`), or a forged internal placeholder, got the renderer's own markup written into the `href` attribute, which closed the attribute early. Such a link now renders as plain text, a formatting marker inside an address stays literal, and a stray NUL character in the source is shown as a replacement character instead of being treated as a placeholder.
