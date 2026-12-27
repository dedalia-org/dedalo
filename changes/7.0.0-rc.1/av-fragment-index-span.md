---
title: A downloaded audiovisual fragment is always the excerpt its index entry describes, and the fragment folders have a size limit.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-media-rotate-fragment-bounds
---
The "Download fragment" buttons of an index entry cut an excerpt of the recording. The start and end of that excerpt used to come from the request, so anyone allowed to read a recording could ask for any span under any entry number, and fill each `fragments` folder with full-length copies.

Dédalo now finds the index entry in the recording's transcription and cuts exactly the span the indexation grid shows for it. Only a transcription the user may read is consulted. An entry number that is not in the transcription is refused. Each `fragments` folder also has a size limit, `DEDALO_AV_FRAGMENT_CACHE_BYTES` (two gigabytes by default): when a new fragment would exceed it, the oldest fragments are deleted. They are cut again the next time someone asks for them.
