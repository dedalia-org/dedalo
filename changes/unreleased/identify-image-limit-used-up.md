---
title: Suggestions still come from similar records when the daily limit of image requests is used up.
type: fixed
audience: developer
date: 2026-12-26
wc: WC-2026-12-26-identify-vision-allowance-partial
---
When `get_proposals` was asked for both sources and the user's daily limit of vision calls was used up, the whole request was refused and the suggestions of similar records were lost. They are now returned, and the answer says that the photograph was not examined: in the entry of the vision source and in the notice `identify.vision_budget_exhausted`. A request for the vision source alone is still refused.

The identification tool is still withdrawn in this version, and it is the tool that lets a user ask for the vision source. So this is seen only when the tool returns.
