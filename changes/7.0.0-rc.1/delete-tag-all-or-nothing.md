---
title: Deleting an index tag is now all or nothing across the transcription's languages.
type: fixed
audience: user
date: 2026-12-13
---
When removing a tag from a transcription failed in one language, the languages before it could stay cleaned while the editor reported a success, or the failure was reported as a malformed tag id. Now a failure in any language leaves the text unchanged in every language, the editor keeps its tag, and the error names what actually failed. Re-issuing the delete is safe. See [dd_component_text_area_api](./api/classes/dd_component_text_area_api.md).
