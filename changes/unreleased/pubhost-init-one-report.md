---
title: A publication-host init run prints its report once, and each fact once
type: fixed
audience: admin
date: 2026-12-01
---
After you answered the decisions, `provision init` printed the whole report a second time (several
hundred lines); it now sums up your answers in one line. A decision an earlier run's kept answer
settles is taken before the report, so the report shows it as answered instead of asking you to
decide; a kept value no longer prints the "Why this is asked" paragraph of a question it does not
ask; and "pairing proved" is said once, not twice.
