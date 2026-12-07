# TODO — Dédalo v7: Publication API v2 date column crash

## Title

**Publication API v2 returns HTTP 500 when serializing zero/partial DATE values (`YYYY-00-00`)**

## Environment

- Dédalo publication API v2
- DB: `web_maternidades_robadas`
- Base: `https://mujerymemoria.org/dedalo/publication/server_api/v2`

## Summary

Records containing partial MySQL dates such as `1984-00-00` or `2017-00-00` cause the whole request to fail with HTTP 500 when the date column is selected.

The same record works if the date column is excluded.

## Minimal reproductions

### Event `82` — `eventos.fecha = 2017-00-00`

Fails:

```bash
curl -i 'https://mujerymemoria.org/dedalo/publication/server_api/v2/web_maternidades_robadas/tables/eventos/records?filter%5Bsection_id%5D=82&lang=lg-spa&limit=1&fields=section_id,fecha'
```

Actual:

```http
HTTP/2 500
content-type: application/problem+json

{
  "type": "https://dedalo.dev/api/problems/internal-error",
  "title": "Internal Server Error",
  "status": 500,
  "detail": "An unexpected error occurred",
  "instance": "/dedalo/publication/server_api/v2/web_maternidades_robadas/tables/eventos/records?filter%5Bsection_id%5D=82&lang=lg-spa&limit=1&fields=section_id,fecha"
}
```

Works when `fecha` is removed:

```bash
curl -i 'https://mujerymemoria.org/dedalo/publication/server_api/v2/web_maternidades_robadas/tables/eventos/records?filter%5Bsection_id%5D=82&lang=lg-spa&limit=1&fields=section_id,titulo'
```

### Event `51` — both date columns invalid

Values:

```text
fecha     = 1984-00-00
fecha_fin = 2011-00-00
```

Fails with either:

```text
fields=section_id,fecha
fields=section_id,fecha_fin
```

### Image `224` — `image.dating = 1984-00-00`

Fails:

```bash
curl -i 'https://mujerymemoria.org/dedalo/publication/server_api/v2/web_maternidades_robadas/tables/image/records?filter%5Bsection_id%5D=224&lang=lg-spa&limit=1&fields=section_id,image,title,description,dating'
```

Actual: HTTP 500 `internal-error`.

Works without `dating`:

```text
fields=section_id,image,title,description
```

## Affected data found

Events:

```text
eventos.section_id = 51  fecha = 1984-00-00  fecha_fin = 2011-00-00
eventos.section_id = 82  fecha = 2017-00-00
```

Images:

```text
image.section_id = 223  dating = 1984-00-00
image.section_id = 224  dating = 1984-00-00
image.section_id = 160  dating = 2011-00-00
image.section_id = 161  dating = 2011-00-00
```

## Impact

- A single invalid date fails the entire record.
- It also fails list queries containing that row, e.g.:

```text
filter[section_id][in]=82|77|76|75|84
```

returns 500 even though four records are valid.

- Clients must omit date columns entirely, losing valid dates for every other record.
- `/batch` queries fail as a unit when one query touches one of these rows.

## Expected behaviour

Selecting a date column should never return HTTP 500.

Recommended representation:

- Return `null` for invalid/partial dates, or
- Return the raw value (`"1984-00-00"`) consistently, and
- Do not fail the containing row, list or batch.

Suggested acceptance criteria:

1. `eventos/records/82?fields=section_id,fecha` returns 200.
2. `image/records/224?fields=section_id,dating` returns 200.
3. A list containing valid and invalid dates returns 200 with invalid values represented predictably.
4. `/batch` succeeds for mixed valid/invalid date rows.
5. Add fixtures for `YYYY-00-00`, `YYYY-MM-00`, `0000-00-00`, and normal dates.

## Likely cause

The date value is being converted to an ISO/`Date` object during v2 serialization. MySQL accepts these partial dates, but JavaScript/ISO conversion (or strict date parsing) throws on them.

Search in v2 date normalization for conversion of `Y-m-d`, `DateTime`, `date_create`, `toISOString`, or `strftime`.

## Useful SQL to find more

```sql
SELECT section_id, fecha, fecha_fin
FROM eventos
WHERE fecha LIKE '%-00-%'
   OR fecha_fin LIKE '%-00-%'
   OR fecha LIKE '0000-%'
   OR fecha_fin LIKE '0000-%';

SELECT section_id, dating
FROM image
WHERE dating LIKE '%-00-%'
   OR dating LIKE '0000-%';
```

## Project workaround

The site avoids selecting date columns on these records. When a date is needed, it retries without the date column and leaves the affected value blank. This is a workaround, not a fix.

## Notes

The exact failing serializer was inferred from the field-selection behaviour; the Dédalo v7 server implementation was not inspected. Other publication tables with partial dates may have the same issue; the SQL above will find them.
