---
title: Automatic transcription no longer overwrites text you typed during the run, nor mixes languages.
type: fixed
audience: user
date: 2026-12-11
---
Text you saved or typed in the transcription while an automatic transcription was running
was replaced by the result without asking. The tool now asks again before replacing it; if you
keep your text, the run's result is not thrown away: "Replace with the run's result" writes it
later, after asking once more, and stays offered until it is written or a newer run replaces it. An
interrupted transcription is resumed only in the language it was transcribing, and the readiness
line names that language. Assigning speakers or rebuilding paragraphs while another language is
still loading is refused instead of writing one language's text into the other. The values in
the Record selector are shown as text.
