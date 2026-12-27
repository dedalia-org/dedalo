---
title: Failure lines in import, maintenance, update and publication reports no longer show the server's internal error text; they name the item, the error and a request id to find it in the server log.
type: security
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-report-issue-entries, WC-2026-12-20-import-refusals-public
---
A report that lists what went wrong per item — an import's failed rows and files, a maintenance
panel's findings, an update run, a publication job — used to copy the exception's own text into
the line: database messages, file paths on the server, answers from remote services. Those lines
reached the browser of anyone who could open the report. Each line now names the item, states the
failure in the error's registered words (translated in the interface) and carries a request id; the
full technical text is in the server log under that request id.

An import that is refused for a reason you can fix — the file holds more rows than the server reads in
one import, it is not UTF-8, a MARC record is malformed, two columns are set to different modes — now
shows that sentence and what to do instead of a generic "invalid request data".
