/**
 * WHEN TWO FILE NAMES ARE ONE FILE (RCZ-039, RDA-640): the equality of a case- and
 * normalization-insensitive volume (APFS, SMB, a Docker Desktop mount), as a fold — two
 * names are one file there when their folds are equal.
 *
 * Such a volume compares by Unicode CASE FOLDING, not by lower case: `ΣΑΣ` and `σας`,
 * `straße` and `STRASSE`, `ﬁ` and `FI` are one file, and none of the pairs has one lower
 * case. The fold is: decompose (NFD, so `ᾳ` is `α` + iota, `İ` is `i` + dot, whatever way
 * they were typed), lower case character by character, then the two short lists below, which
 * are every other mapping of Unicode's CaseFolding.txt (C + F).
 *
 * ONE definition with two spellings: `foldFileName` for the claim locks and the address
 * comparison, `fileNameFoldSql` for the stored names (db/matrix.ts) and their index
 * (migration 0023). media_image_id_native compares the two over every cased character.
 */

/** Characters that fold to ONE other character their lower case is not. */
const FOLDED_FROM = 'µſςϐϑϕϖϰϱϵ\u0345\u1c80\u1c81\u1c82\u1c83\u1c84\u1c85\u1c86\u1c87\u1c88';
const FOLDED_TO = 'μsσβθφπκρειвдосттъѣꙋ';

/** Characters that fold to SEVERAL. */
const EXPANSIONS: readonly (readonly [string, string])[] = [
	['ß', 'ss'],
	['ŉ', 'ʼn'],
	['ẚ', 'aʾ'],
	['ﬀ', 'ff'],
	['ﬁ', 'fi'],
	['ﬂ', 'fl'],
	['ﬃ', 'ffi'],
	['ﬄ', 'ffl'],
	['ﬅ', 'st'],
	['ﬆ', 'st'],
	['և', 'եւ'],
	['ﬓ', 'մն'],
	['ﬔ', 'մե'],
	['ﬕ', 'մի'],
	['ﬖ', 'վն'],
	['ﬗ', 'մխ'],
];

const FOLDS: ReadonlyMap<string, string> = new Map([
	...[...FOLDED_FROM].map((from, index) => [from, [...FOLDED_TO][index] as string] as const),
	...EXPANSIONS,
]);

/** The fold of a file name. Character by character: a word's last Σ lowers like any other. */
export function foldFileName(name: string): string {
	return Array.from(name.normalize('NFD'), (character) => {
		const lower = character.toLowerCase();
		return FOLDS.get(lower) ?? lower;
	}).join('');
}

/**
 * The same fold of a SQL text expression. The collation is NAMED: the database's own
 * `lower()` folds ASCII only under a `C` ctype, so there `Ánfora_1` and `ánfora_1` were
 * accepted as two names of one file (RDA-187).
 */
export function fileNameFoldSql(expression: string): string {
	const lowered = `lower(normalize(${expression}, NFD) COLLATE "pg_c_utf8")`;
	return EXPANSIONS.reduce(
		(folded, [from, to]) => `replace(${folded}, '${from}', '${to}')`,
		`translate(${lowered}, '${FOLDED_FROM}', '${FOLDED_TO}')`,
	);
}
