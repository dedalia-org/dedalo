---
title: The thesaurus no longer lists a top term the user cannot open.
type: fixed
audience: user
date: 2026-12-07
wc: WC-2026-12-07-thesaurus-root-terms-record-scoped
---
A user whose projects did not include a thesaurus's top term saw that term listed in the thesaurus area, stuck on "Loading", and the browser console reported an error. The thesaurus now lists only the top terms the user may open — the same projects and record-permission rule the term itself applies — and a thesaurus none of whose top terms the user may open stays searchable (its terms the user may open are still found) without listing a top term. Administrators see every top term, as before.
