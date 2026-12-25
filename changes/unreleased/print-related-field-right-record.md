---
title: A related field placed on a printed page shows the related record, not the record that has the same number.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
In the Print tool, a field reached by opening a relation and dropped into a cell or onto the page printed the value of whichever related record had the same id as the printed one. It now prints the relation with that field as its column. A saved template with such a cell is corrected when you open it; save it to keep the correction, and check sheets printed with it before. Dropping a field on a table no longer replaces its default columns either, and a relation that could not be read is marked with ⚠ instead of printing as empty. A field reached through two relations also prints for the rows of every kind of record the first one points to (the places of every country, not only of the one you picked it in), and a field reached through *Projects* or a dataframe slot prints as a column instead of the project's name. See [Print](./using/tools/using_print.md).
