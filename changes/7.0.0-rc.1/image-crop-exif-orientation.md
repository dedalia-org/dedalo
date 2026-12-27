---
title: Cropping or rotating an image keeps the area you selected also in retouched masters taken with the camera turned.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc:
---
A camera photo stored as retouched image keeps its pixels unturned and says in its metadata how to show them.
The crop and rotation tools ignored that, so another area of that file was cut, or it was turned the wrong way,
while the smaller versions were right. The split of a photo in obverse and reverse follows the same rule.
