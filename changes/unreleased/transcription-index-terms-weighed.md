---
title: Opening a transcription whose index holds the same term many times no longer looks the term up again for each copy.
type: fixed
audience: user
date: 2026-12-17
breaking: false
---
The index and reference tags of a transcription were each resolved to their term one by one, even when the same term appeared hundreds of times, and that work was not counted against the request's limit. Each distinct term is now looked up once, and the work is counted before it starts. The list of tags shown is the same.
