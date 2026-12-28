---
title: The Default view of the transcription print tool shows people's names and note titles as text, whatever characters they contain.
type: security
audience: user
date: 2026-12-18
---
A name or a note title that contained HTML code was inserted into the printed page as code: a name could add links, forms or redirections to the page of every user who opened the view. Names and note titles are now always shown as they were typed. A mark stored inside an HTML attribute stays there, and a person or note mark that cannot be read no longer leaves the view empty.
A `<` typed next to a mark in a transcription stays a `<`: it can no longer turn the text after it into code.
