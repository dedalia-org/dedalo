---
title: The Publication API v2 documentation pages no longer contact any other server.
type: fixed
audience: admin
date: 2026-11-30
---
Opening `<API v2 address>/docs/swagger` made the visitor's browser ask `validator.swagger.io`
for a badge, with your site's OpenAPI address in the request; `/docs/scalar` loaded its fonts
from `fonts.scalar.com`. Both are off now, together with Scalar's telemetry, AI agent, MCP and
share panels and its "open in the hosted client" button. Every page under `/docs` is also
answered with a `Content-Security-Policy` that lets the browser load and reach your own
address only, so a later version of either viewer cannot start calling out again. The pages
look the same, except that Scalar uses the reader's system fonts. **Try it out** still works:
it calls the API on the same address.
