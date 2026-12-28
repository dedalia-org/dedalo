---
title: A Publication API release that cannot be written safely to the disk is taken back.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When the disk of a publication host failed at the moment a release was put in place, the push was reported as failed but the new release stayed in place, unproved. The previous release is now put back. A restart that could not be judged is also treated as a failure, and undone.
