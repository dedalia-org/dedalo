---
title: Files a publication host cannot delete no longer stop its media copy.
type: fixed
audience: admin
date: 2026-12-17
---
When a publication host held many copied files its agent could not delete (files copied there by another account, or a disk remounted read-only), every copy round added more of them to the list of deletions still to confirm. After a few rounds that list filled the file the publication-host state is kept in, and every round failed before copying anything: newly published media no longer reached that host, and the other hosts could no longer record their own state either. A round now adds new deletions only while the host's unconfirmed ones stay small. It still tries again the ones it has, and it still copies newly published media. Once the host can delete its files again, the remaining deletions go through.
