---
title: Importers and automatic tools read the stored value of an alias field before writing to it.
type: fixed
audience: user
date: 2026-12-23
---
Where a section shows a field through an alias, the RDF import, the media import, and the transcription, translation, PDF text and time code tools looked for the value in the wrong place and found the field empty. They could replace a value chosen by a person, or add a second one. They now read the value the field really holds.
