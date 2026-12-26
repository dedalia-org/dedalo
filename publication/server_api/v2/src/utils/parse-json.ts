/**
 * The one decode step between the driver and the API's JSON: it turns Dédalo's
 * JSON-in-TEXT columns back into structure, so the wire carries real objects and
 * arrays rather than strings containing JSON.
 *
 * Every read path runs through it, by db/column-formats.decodeRows, which hands in what the
 * engine DECLARED for the table's columns (RDA-439): a 'json' column is parsed, a 'text' one
 * is never touched. A column with no declaration (db/column-formats) has only the shape of its VALUE as evidence, and there bare numbers in brackets
 * (`[12]`) stay text: they are also cataloguing notation, and decoding dropped the brackets
 * and could change the digits.
 *
 * Unwrapping is ONE level deep per string: a parsed value is not re-scanned, so JSON
 * nested inside a JSON string stays a string. The recursion below walks the row
 * structure, not the results of parsing.
 */

/** column (lower case) → its declared format. */
export type ColumnFormats = Readonly<Record<string, unknown>>;

const UNDECLARED: ColumnFormats = {};

// Recursively parses JSON-string columns (Dédalo stores JSON in TEXT columns, which
// the driver hands back as strings) into real objects/arrays. Rows are freshly
// fetched and owned by the caller, so this mutates them in place to avoid
// rebuilding an object per row/value. Output is identical to a rebuild.
export function parseJsonStrings<T>(data: T, formats: ColumnFormats = UNDECLARED): T {
  if (data === null || typeof data !== 'object') return data;

  if (Array.isArray(data)) {
    const arr = data as unknown[];
    for (let i = 0; i < arr.length; i++) {
      arr[i] = parseJsonStrings(arr[i], formats);
    }
    return data;
  }

  const obj = data as Record<string, unknown>;
  for (const key in obj) {
    const value = obj[key];
    if (typeof value === 'string') {
      if (isJsonCell(key, value, formats)) {
        try {
          obj[key] = JSON.parse(value);
        } catch {
          // leave the original string on parse failure
        }
      }
    } else if (typeof value === 'object' && value !== null) {
      parseJsonStrings(value); // recurse in place
    }
  }

  return data;
}

/** The declaration decides; without one, the shape of the value does. */
function isJsonCell(column: string, value: string, formats: ColumnFormats): boolean {
  if (!isJsonLike(value)) return false;
  const name = column.toLowerCase();
  const declared = Object.hasOwn(formats, name) ? formats[name] : undefined;
  if (declared === 'json') return true;
  return declared !== 'text' && !BRACKETED_NUMBERS.test(value);
}

/** `[1936]`, `[12]`, `[1936.50]`: supplied data in cataloguing notation, or a list of numbers. */
const BRACKETED_NUMBERS = /^\[[\s\d.,eE+-]*\d[\s\d.,eE+-]*\]$/;

/**
 * Cheap pre-filter: only strings that could plausibly be a JSON object/array are
 * handed to JSON.parse. It must also END with the matching bracket — a transcription
 * beginning "[sic] the witness said…" opens with `[` but is prose, and trying to parse
 * every such field was pure waste. (Parsing still fails safely — the catch keeps the
 * original string — so this is about not treating ordinary text as a parse candidate.)
 */
export function isJsonLike(value: string): boolean {
  if (value.length < 2) return false;

  const first = value[0];
  const last = value[value.length - 1];

  return (first === '[' && last === ']') || (first === '{' && last === '}');
}
