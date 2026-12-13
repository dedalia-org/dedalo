---
title: A publication run that fails part-way no longer forgets the records it already withdrew or published.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
wc: WC-2026-10-21-unpublish-markers-durable
---
When a publication run withdrew records from the public site and then failed before it could
save its progress, the note that a withdrawal was still owed was lost with the failed step, while
the withdrawal itself had already happened on the site. A withdrawal the run could not complete
was then never retried, and a completed one did not show as *unpublished* in the record's
publication history. Likewise, records the failed run had already published lost the entry recording that publication. All of these are now recorded even when the run fails — including records a failing write had already published in part, and only what the publication target actually holds.
