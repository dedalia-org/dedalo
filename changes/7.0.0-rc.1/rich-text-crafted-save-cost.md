---
title: Saving a very long formatted text built to be slow holds the server for less time.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-10-11-rich-text-sanitizer-tokenizer
---
A crafted text of about 8 MB held the server for about 10 seconds while it was cleaned; now it is about 3 to 4.
Ordinary texts are stored as before.
