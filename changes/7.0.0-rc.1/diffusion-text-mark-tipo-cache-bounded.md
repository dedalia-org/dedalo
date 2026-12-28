---
title: Publishing texts with many invented record links no longer grows the publication job's memory without limit.
type: fixed
audience: admin
date: 2026-12-17
---
Since published texts check whether each record they link to is published, a publication job remembered the section of every link it met, including sections that do not exist, for the whole job. Texts with many distinct invented links could therefore make a long job keep growing. That memory is now bounded like the job's other per-record memories.
