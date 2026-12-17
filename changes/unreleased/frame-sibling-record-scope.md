---
title: A dataframe read through another section no longer shows the frames of a record the reader may not see.
type: security
audience: user
date: 2026-12-17
breaking: false
wc: WC-2026-12-13-nested-emission-judged
---
A request could name another section for a portal's dataframe (the rating or role attached to each link) and receive the frames stored on the record of that section with the same number, even when that record belonged to a project the reader cannot access. That record is now checked against the reader's projects first; when it is out of reach the dataframe comes back empty, exactly as for a record with no frames.
