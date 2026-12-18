---
title: The transcription tool no longer says a result was saved when it was not
type: fixed
audience: user
date: 2026-12-18
wc: WC-2026-12-18-transcription-save-job-handle
---

- When the server refuses to save a transcription, the tool says so and keeps the result so you can try again. Before, it said "Transcription completed".
- An on-premise engine only fills an empty transcription. The tool now tells you this before it starts, and at the end it tells you whether the text was saved.
- A browser result you chose to keep is no longer lost when you start an on-premise run.
- If the server was restarted during an on-premise run and the result cannot be known, the tool says so. Before, it could report another language's text as the saved result.
