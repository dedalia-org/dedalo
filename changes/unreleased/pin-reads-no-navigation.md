---
title: The assistant's record reader always reads the record it asks for.
type: fixed
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-pin-reads-no-navigation
---
When the AI assistant (or the MCP record tool) read one record of a section, the server mixed in
the position and filter the user had last used in that section's list, so the read could come back
empty or show a different record. A read of a single record now ignores the saved list position.
