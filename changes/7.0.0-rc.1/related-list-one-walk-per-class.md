---
title: A list whose records are linked into one large related group no longer recomputes the whole group for every row.
type: fixed
audience: user
date: 2026-12-13
---
When the rows of a list page belong to one group of records linked through a multidirectional related field, the group is now worked out once for the page instead of once per row, so such a list no longer stalls the server for seconds or minutes. Each row still shows the same references and count. In a list, the references of the second and later rows of one group may appear in a different order than when the record is opened on its own. A record's own related terms are no longer repeated among its computed references, which used to depend on the order the terms were stored in.
