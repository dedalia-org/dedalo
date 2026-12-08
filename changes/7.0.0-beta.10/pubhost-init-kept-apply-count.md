---
title: A kept "Apply these changes?" answer quotes the question as it was asked
type: fixed
audience: admin
date: 2026-12-01
---
When a publication-host init run that did not finish is run again, it reuses your earlier yes to
*Apply these N changes?* if none of the changes left has changed. It quoted that question with
today's count: after a run that asked about 20 changes had done 13 of them, the next run said
*Apply these 7 changes? yes*, a question you were never asked. It now quotes the question as it
was asked, *Apply these 20 changes? yes*, and says that the 7 changes still to do were among them.
When the changes left were confirmed across several runs, it names each question.
