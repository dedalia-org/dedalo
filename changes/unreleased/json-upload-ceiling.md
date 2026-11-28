---
title: Uploading a file into a JSON field is limited to 64 MB.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-json-upload-ceiling
---
A file uploaded into a JSON field was read whole into the server's memory, up to the general
2 GB upload limit, which could stall the server for everyone. A JSON file larger than 64 MB is
now refused before it is read, with a message naming the file, its size and the limit, and
nothing is written. Smaller files are imported as before.
