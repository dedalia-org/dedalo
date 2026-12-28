---
title: The audiovisual build progress stops when you leave the record, and another user's build no longer reloads your editor.
type: fixed
audience: user
date: 2026-12-11
---
The progress readout of a media build kept counting after the record was closed or
re-rendered. A build started by another user also made your component reload as if it were
yours. The readout now stops with the record, and only your own build reloads the component;
another user's build is re-checked quietly.
