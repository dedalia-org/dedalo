/**
 * CONFIG CATALOG — domain: tools
 *
 * GENERATED SCAFFOLD (probe_emit_catalog.ts). Hand-edit from here on.
 */

import type { CatalogEntry } from '../catalog_types.ts';
import { legacyAwareDefaultDir } from '../legacy_dir_default.ts';

export const TOOLS_KEYS = {
	DEDALO_ADDITIONAL_TOOLS: {
		type: 'tool_roots',
		scope: 'operator',
		default: undefined,
		heading: 'Defining additional tool roots',
		typeLabel: 'array of objects',
		typeSuffix: '*optional*',
		doc: `This parameter defines extra directories where Dédalo will look for tools, besides the \`tools/\` directory of the installation itself.

Tools kept outside the Dédalo directory survive an update of the code and can be versioned on their own, which is what an institution developing its own tools wants. Every entry is an object with a \`path\` (the directory on disk holding the tool packages) and a \`url\` (the address the web server publishes that directory at, because the browser loads the tool's own interface code from there). The url must be an address of THIS site — a full address pointing at another host is rejected — and serving the directory at that address is your job, not Dédalo's.

The list is empty by default. The installation's own \`tools/\` directory is always searched first and always wins a name collision, so an additional root can never quietly replace a tool that ships with Dédalo; a root that does not exist, is not a directory, or sits in a system temporary directory is refused and reported at boot. A value that is not a JSON list configures no root, and an entry without a \`path\` or with a url of another site is left out: the server log names the key, the entry and the reason.

\`\`\`bash
DEDALO_ADDITIONAL_TOOLS=[{"path":"/srv/custom_tools","url":"/custom_tools"}]
\`\`\``,
	},
	DEDALO_TRANSFORM_DEFINITIONS_DIR: {
		type: 'string',
		scope: 'operator',
		default: () =>
			legacyAwareDefaultDir(
				'DEDALO_TRANSFORM_DEFINITIONS_DIR',
				['install', 'transform_definition_files'],
				['transform_definition_files'],
			),
		defaultDoc:
			'`<private dir>/transform_definition_files` — a legacy `<install dir>/install/transform_definition_files` holding files keeps being used so nothing moves',
		heading: 'Defining the transform definitions directory',
		typeLabel: 'string',
		doc: `This parameter defines the directory holding the transform definition files — the JSON declarations that drive the \`move_*\` maintenance widgets (move a tipo, move a locator, move data into a portal or into a table, move a language).

A transformation of this kind is written down before it is run: the file lists, item by item, what is moved where. The widget reads the files of its own subdirectory (\`<dir>/move_tld/\`, \`<dir>/move_locator/\`, …) and offers them to the operator; only \`.json\` files sitting directly in that subdirectory are read, never a path that climbs out of it.

Two transforms accept two spellings of a key, so the files written for v6 run unchanged: \`move_lang\` reads the component as \`component_tipo\` or \`tipo\`, and \`"to_nolan": true\` or \`"perform": ["lang_to_nolan"]\`; \`move_to_table\` reads the section as \`source_section\` or \`section_tipo\`.

Unset, Dédalo reads them from \`transform_definition_files\` inside the private directory — OUTSIDE the code tree, because a code update replaces the whole install directory and your transformations are institution-specific data an update must not touch. An install that still keeps files at the legacy in-tree \`install/transform_definition_files\` location is not moved: while that directory holds files and this key is unset, it keeps being used. Point the key at a directory of your own to place them anywhere else.

\`\`\`bash
DEDALO_TRANSFORM_DEFINITIONS_DIR="/srv/dedalo_transforms"
\`\`\``,
	},
	// TOOLS_ENABLE_REGISTRY_IMPORT retired 2026-10-30 (update audit 2026-10-29,
	// U-39): a PHP-coexistence write switch no caller consulted any more — the
	// installer, the Register tools widget and the update run write explicitly. A
	// leftover line in .env configures nothing.
	// TOOLS_REGISTRY_CACHE_TTL_MS retired 2026-11-20: read by nothing since the
	// cutover deleted the registry TTL (every registry write invalidates the cache).
	// An unknown .env key is ignored, so a leftover line still boots.
} as const satisfies Record<string, CatalogEntry>;
