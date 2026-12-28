---
title: A transcription is followed to its real end, and never mixes recordings or languages
type: fixed
audience: user
date: 2026-12-24
breaking: false
---

- An on-premise transcription of more than half an hour is no longer given up: the server waits for it and saves the text.
- An on-premise engine also fills a language whose text you deleted. Before, it refused when another language had text.
- When an on-premise run ends, changes you have not saved in the editor are kept. The tool tells you the transcription was saved. Before, the editor was reloaded and they were lost.
- A second window on the same recording no longer stays on "Processing" when the run ends.
- A browser run says "Transcription completed" only once the text is saved.
- **Cancel** also works while the audio is being prepared. Before, the run went on.
- An interrupted transcription is offered only for the same recording. Before, the text of a replaced file could be added to the new one. Runs interrupted before this update are not offered, because they do not say which recording they belong to.
- A language the speech models do not know is refused. Before, the recording was transcribed as if it were English. More languages are known, such as Swahili and Yoruba.
- When both speaker models are downloaded, a failure of either one is shown.
