// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * COLUMN_SECTIONS
 *
 * The sections of a printed relation table (RDA-091). A portal may point at
 * several sections (a place field over two toponymies), so:
 *  - a CELL is always read from its ROW's own section — the related record's;
 *    a section_id means nothing in another section;
 *  - a COLUMN carries the full list of sections its component serves. The list
 *    decides only whether a row has that column at all (blank when not in it),
 *    never which record is read.
 * Pure functions, no DOM.
 */

/**
 * SECTION_LIST
 * A declared section_tipo as a list: the server sends a string for one section
 * and an array for several. Entries may be enriched ({tipo, label…}).
 * @param {string|Array|null|undefined} declared
 * @returns {Array<string>}
 */
export const section_list = (declared) => {
	const list = Array.isArray(declared) ? declared : [declared];
	return [
		...new Set(
			list
				.map((el) => (el && typeof el === 'object' ? el.tipo : el))
				.filter((el) => typeof el === 'string' && el !== ''),
		),
	];
}; //end section_list

/**
 * COLUMN_COVERS
 * Does the column serve the records of this section? Only an ARRAY is a list: a
 * plain string is where a dragged field was picked from (or a layout saved
 * before the list was kept), so it says nothing about the portal's other
 * sections and the record is asked.
 * @param {Object} col - column descriptor
 * @param {string} section_tipo - the related record's section
 * @returns {boolean}
 */
export const column_covers = (col, section_tipo) =>
	!Array.isArray(col.section_tipo) || col.section_tipo.includes(section_tipo); //end column_covers

/**
 * RELATED_SECTIONS
 * Every section a relation component may point at: the targets its config
 * declares, then any other section its entries are in.
 * @param {Object} component - a built portal/relation instance
 * @returns {Array<string>}
 */
export const related_sections = (component) => {
	const declared = component.context?.request_config?.[0]?.sqo?.section_tipo;
	const entries = Array.isArray(component.data?.entries) ? component.data.entries : [];
	return section_list([...section_list(declared), ...entries.map((e) => e?.section_tipo)]);
}; //end related_sections

/**
 * CHAIN_SECTIONS
 * The sections each step of a deep column may be in (RDF-25). A step keeps the ONE
 * section it was picked in, while the relation before it may point at several (one
 * toponymy per country): a step is asked for in all of them, or the rows of the others
 * print blank. A relation that points at its own section does so in each sibling.
 * @param {Function} targets_of - async (section_tipo, tipo) => the relation's targets
 * @param {Object} root - {section_tipo, tipo} the relation the column hangs from
 * @param {Array<Object>} path - the column's steps, [{section_tipo, tipo}]
 * @returns {Promise<Array<Array<string>>>} one list per step, its own section first
 */
export const chain_sections = async (targets_of, root, path) => {
	const chain = [];
	let relation = { tipo: root.tipo, sections: section_list(root.section_tipo) };
	for (const step of path) {
		const [asked] = relation.sections;
		const targets = section_list(await targets_of(asked, relation.tipo));
		const siblings = targets.includes(asked) ? relation.sections : [];
		const sections = section_list([...section_list(step?.section_tipo), ...targets, ...siblings]);
		chain.push(sections);
		relation = { tipo: step?.tipo, sections };
	}
	return chain;
}; //end chain_sections

/**
 * RELATED_COLUMNS
 * The component columns of a relation table: every ddo of the config's show that
 * serves at least one of the sections pointed at. The others are paired to the
 * PARENT record (dataframe qualifiers) and have no value per related record. A
 * tipo declared once per section is ONE column over all of them.
 * @param {Array<Object>} ddo_map
 * @param {Array<string>} targets - related_sections(); empty = unknown, all kept
 * @returns {Array<Object>} [{type:'component', label, tipo, section_tipo:[…], model}]
 */
export const related_columns = (ddo_map, targets) => {
	const by_tipo = new Map();
	for (const ddo of ddo_map) {
		if (!ddo || !ddo.tipo || !ddo.label) continue;
		const sections = section_list(ddo.section_tipo);
		if (targets.length && sections.length && !sections.some((st) => targets.includes(st))) continue;
		const known = by_tipo.get(ddo.tipo);
		by_tipo.set(
			ddo.tipo,
			known
				? { ...known, section_tipo: merged_sections(known.section_tipo, sections) }
				: {
						type: 'component',
						label: ddo.label,
						tipo: ddo.tipo,
						section_tipo: sections.length ? sections : null,
						model: ddo.model,
					},
		);
	}
	return [...by_tipo.values()];
}; //end related_columns

/** Two lists as one; null (= every section) wins. */
const merged_sections = (known, sections) =>
	known === null || !sections.length ? null : section_list([...known, ...sections]); //end merged_sections

/**
 * ENTRIES_BY_SECTION
 * The related records grouped by their own section, in order of appearance.
 * @param {Array<Object>} entries - [{section_id, section_tipo}]
 * @returns {Map<string, Array<Object>>}
 */
export const entries_by_section = (entries) => {
	const groups = new Map();
	for (const entry of entries) {
		if (!groups.has(entry.section_tipo)) groups.set(entry.section_tipo, []);
		groups.get(entry.section_tipo).push(entry);
	}
	return groups;
}; //end entries_by_section

// @license-end
