/**
 * THE MEDIA-RULE TEMPLATES ROOT RENDERS FROM (RCY-189/194/205, owner ruling
 * RCX-245 2026-12-10) — generated INTO deploy/dedalo-media-rules.sh.
 *
 * Root never takes the engine's media rules on trust: the service user writes
 * them (MEDIA_PATH), and a shape check let a compromised instance smuggle a
 * file-existence oracle (`if (-f …/$http_x)`), a `location /` that broke
 * `nginx -t` host-wide, or a host-wide map prefix of its choosing through.
 * So the root copy must be BYTE-EQUAL to what THIS RELEASE's generator
 * (src/core/media/protection.ts) writes, with holes only for the values the
 * instance legitimately chooses — and root renders the copy itself.
 *
 * This module turns the generator's own output into those templates: it renders
 * every artifact with SENTINEL inputs and swaps each sentinel for a hole:
 *
 *   @ROOT@       the media root (= the script's --source, a root fact)
 *   @MEDIADIR@   DEDALO_MEDIA_DIR (the script's --media-dir, a root fact)
 *   @HASH@       the config-hash comment (64 hex)
 *   @QUALITIES@  rule B's public-quality alternation (literal folders, `\.` escaped)
 *   @PREFIX@     the SVG envelope prefix `<media dir>/<image folder>` (literal)
 *   @TYPEFOLDERS@ the served type-folder alternation (DEDALO_*_FOLDER — literal
 *                names; RCZ-043), the release default in template default_typefolders
 *   @MASTERS@    Rule B's refused-name list below the quality (the master tiers,
 *                case-classed, and `deleted` — which the script REQUIRES; RCZ-043),
 *                the release default in template default_masters
 *   @ADDONS@     (Apache) the MEDIA_HTACCESS_ADDONS lines — a CLOSED GRAMMAR the
 *                script checks line by line (RCX-245 ruling)
 *
 * `bun run scripts/media_rules_templates.ts` rewrites the generated region;
 * `--check` exits 1 when it is stale. The gate (test/unit/media_rules_copy_native
 * .test.ts) holds the committed region equal to this render, so a generator
 * change without a re-render is red, never a script that refuses every
 * install's rules.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config/config.ts';
import {
	buildHtaccess,
	buildNginxConf,
	buildNginxMap,
	mediaRoot,
	ruleBRefusedAlternation,
	typeFolderAlternation,
} from '../src/core/media/protection.ts';

/** The script the templates live in. */
export const MEDIA_RULES_SCRIPT = join(import.meta.dir, '..', 'deploy', 'dedalo-media-rules.sh');

const BEGIN =
	'# >>> GENERATED media-rule templates (bun run scripts/media_rules_templates.ts) — do not edit';
const END = '# <<< GENERATED media-rule templates';

/** The heredoc terminator (never a line of any template). */
const EOT = 'DEDALO_TEMPLATE';

const QUALITY_SENTINEL = 'QUALITYSENTINEL';
const QUALITY_SENTINEL_2 = 'QUALITYSENTINELTWO';
const ADDON_SENTINEL = 'ADDONSENTINELLINE';

/** One template: its name in the script and its text with holes. */
export interface MediaRuleTemplate {
	readonly name: string;
	readonly text: string;
}

/** Escape a literal for a PCRE (the generator's own escaping of the envelope prefix). */
function pcreLiteral(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The envelope prefix as the generator writes it: `<media dir>/<image folder>`, escaped. */
function envelopePrefix(): string {
	const folder = config.media.image.folder.replace(/^\/+|\/+$/g, '');
	return `${pcreLiteral(config.mediaDir)}/${pcreLiteral(folder)}`;
}

/** Every literal occurrence of `from` in `text` replaced by `to`. */
function swap(text: string, from: string, to: string): string {
	return text.split(from).join(to);
}

/**
 * ONE ALTERNATIVE of rule B's quality alternation, as the generator writes it for
 * the sentinel quality: `QUALITYSENTINEL<mid>` (the generator lets each quality
 * cross a bounded number of segments — `<folder>/(?:<segment>)*<rest>` — so an
 * alternative is more than the folder). Derived from the generator's OWN render
 * of one and of two qualities: the text from the first sentinel up to `|<second>`.
 */
function qualityAlternative(): { one: string; mid: string } {
	const two = buildHtaccess('publication', [QUALITY_SENTINEL, QUALITY_SENTINEL_2]);
	const start = two.indexOf(QUALITY_SENTINEL);
	const end = two.indexOf(`|${QUALITY_SENTINEL_2}`);
	if (start < 0 || end < start) {
		throw new Error(
			'media_rules_templates: rule B renders no quality alternation to derive the hole from',
		);
	}
	const one = two.slice(start, end);
	if (!buildHtaccess('publication', [QUALITY_SENTINEL]).includes(one)) {
		throw new Error('media_rules_templates: one quality does not render as an alternative of two');
	}
	return { one, mid: one.slice(QUALITY_SENTINEL.length) };
}

/** Generator output → template: each sentinel (and each config-derived value) becomes its hole. */
function holes(text: string, root: string): string {
	let out = swap(text, root, '@ROOT@');
	out = out.replace(/^# config-hash: [0-9a-f]{64}$/gm, '# config-hash: @HASH@');
	out = swap(out, qualityAlternative().one, '@QUALITIES@');
	out = swap(out, typeFolderAlternation(), '@TYPEFOLDERS@');
	out = swap(out, ruleBRefusedAlternation(), '@MASTERS@');
	out = swap(out, ADDON_SENTINEL, '@ADDONS@');
	out = swap(out, `/dedalo/${envelopePrefix()}/`, '/dedalo/@PREFIX@/');
	return swap(out, `/dedalo/${config.mediaDir}`, '/dedalo/@MEDIADIR@');
}

/** The media root the generator writes into its marker probes (refused when unset). */
function generatorRoot(): string {
	const root = mediaRoot();
	if (root === null || root === '') {
		throw new Error(
			'media_rules_templates: the media root is unset — the templates are derived from the probes that name it',
		);
	}
	return root.replace(/\/+$/, '');
}

/** Every template the script renders from (see the header). */
export function mediaRuleTemplates(): MediaRuleTemplate[] {
	const root = generatorRoot();
	const q = [QUALITY_SENTINEL];
	const addons = [ADDON_SENTINEL];
	const raw: [string, string][] = [
		['nginx_off', buildNginxConf('off')],
		['nginx_private', buildNginxConf('private')],
		['nginx_publication', buildNginxConf('publication', q)],
		['nginx_map', buildNginxMap()],
		['apache_off', buildHtaccess('off')],
		['apache_private', buildHtaccess('private')],
		['apache_private_addons', buildHtaccess('private', [], addons)],
		['apache_publication', buildHtaccess('publication', q)],
		['apache_publication_addons', buildHtaccess('publication', q, addons)],
	];
	return [
		...raw.map(([name, text]) => ({ name, text: holes(text, root) })),
		// The fixed text after each quality's folder (the script tokenizes the hole by it).
		{ name: 'quality_mid', text: `${qualityAlternative().mid}\n` },
		// The release defaults of the config-derived holes (an ABSENT file renders with them).
		{ name: 'default_typefolders', text: `${typeFolderAlternation()}\n` },
		{ name: 'default_masters', text: `${ruleBRefusedAlternation()}\n` },
	];
}

/** A template as a heredoc body: the text minus its one final newline (cat adds it back). */
function heredocBody(template: MediaRuleTemplate): string {
	if (!template.text.endsWith('\n') || template.text.endsWith('\n\n')) {
		throw new Error(`media_rules_templates: ${template.name} does not end in exactly one newline`);
	}
	if (template.text.split('\n').includes(EOT)) {
		throw new Error(`media_rules_templates: ${template.name} holds the heredoc terminator`);
	}
	return template.text.slice(0, -1);
}

/** The generated region (markers included). */
export function generatedRegion(): string {
	const cases = mediaRuleTemplates().map(
		(template) => `\t${template.name}) cat <<'${EOT}'\n${heredocBody(template)}\n${EOT}\n\t;;`,
	);
	return [
		BEGIN,
		"# template <name> — the release generator's artifact with its holes (see the header).",
		'template() {',
		'\tcase "$1" in',
		...cases,
		'\t*) return 1 ;;',
		'\tesac',
		'}',
		END,
	].join('\n');
}

/** The script text with its region replaced by `region` (refuses a script without the markers). */
export function withRegion(script: string, region: string): string {
	const start = script.indexOf(BEGIN);
	const end = script.indexOf(END);
	if (start < 0 || end < start) {
		throw new Error('media_rules_templates: the script has no generated region markers');
	}
	return `${script.slice(0, start)}${region}${script.slice(end + END.length)}`;
}

if (import.meta.main) {
	const script = readFileSync(MEDIA_RULES_SCRIPT, 'utf8');
	const next = withRegion(script, generatedRegion());
	if (process.argv.includes('--check')) {
		if (next !== script) {
			console.error(
				'deploy/dedalo-media-rules.sh: the media-rule templates are stale — run bun run scripts/media_rules_templates.ts',
			);
			process.exit(1);
		}
		console.log('media-rule templates current');
	} else if (next !== script) {
		writeFileSync(MEDIA_RULES_SCRIPT, next);
		console.log('deploy/dedalo-media-rules.sh: media-rule templates re-rendered');
	} else {
		console.log('media-rule templates already current');
	}
}
