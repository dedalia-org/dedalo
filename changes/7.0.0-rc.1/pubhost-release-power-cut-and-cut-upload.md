---
title: A Publication API release survives a power cut, and an upload that stops no longer blocks later ones.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Before, a work system that disappeared in the middle of an upload left the API *busy* until the agent was restarted: now an upload, of a release or of a copied media file, is given up after 30 seconds without a byte, and the next one can start. A slow upload that keeps arriving is not cut. A release is written to disk completely before it becomes the current one; one whose record is damaged is unpacked again instead of being refused for good. If the agent stops while it waits for a new v2 release to answer, it finishes the check when it starts again, and puts the previous release back when the new one does not answer.
