---
title: Automatic transcription saves into the language it transcribed, and swapping speakers keeps both people.
type: fixed
audience: user
date: 2026-12-06
---
The transcription tool's language selector could be changed while an in-browser automatic
transcription was running, and the result was then saved into whichever language was shown when
the run ended, replacing its text. The language is now locked for the whole run, and the run asks
before replacing a language that already has a transcription. In "Assign speakers", swapping two
speakers (or re-assigning one onto a speaker another row also changes) gave every turn to one
person; all assignments are now applied together, so each turn gets the speaker you chose.
