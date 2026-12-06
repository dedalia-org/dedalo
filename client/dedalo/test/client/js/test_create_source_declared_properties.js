// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

import { area_common } from '../../../core/area_common/js/area_common.js';
import { common, create_source, declared_properties_of } from '../../../core/common/js/common.js';
import { data_manager } from '../../../core/common/js/data_manager.js';
import { widget_common } from '../../../core/widgets/widget_common/js/widget_common.js';

/**
 * TEST_CREATE_SOURCE_DECLARED_PROPERTIES
 * The client half of the client-config door (WC-2026-12-05-client-config-door):
 * create_source sends `source.properties` = the instance's DECLARED properties
 * (common.js declared_properties_of) and nothing else — never the server
 * context echo in self.properties, never a page element's start-context
 * properties (page.js marks them `properties_from_context`).
 *
 * Why it matters (review of 7b9d7e6849, S2): a start-served component page
 * element carries its EMITTED properties (a resolved state_of_component msg,
 * map_sources picker entries) — not the ontology config the door compares with —
 * so sending them back is refused (request.config_override_refused) and the
 * deep-linked component page breaks. The real-server leg below proves both
 * halves: the echo IS refused, the source the client now builds is served.
 */

const DECLARED = { view: 'mosaic' };
const ECHO = { view: 'line', state_of_component: { deprecated: { msg: 'resolved text' } } };

const fake = (extra) => ({
	model: 'component_input_text',
	type: 'component',
	tipo: 'test52',
	section_tipo: 'test3',
	section_id: 1,
	mode: 'edit',
	lang: 'lg-nolan',
	properties: ECHO,
	...extra,
});

describe('create_source: declared properties only', () => {
	it('declared_properties_of: creation properties are declared; context ones and none are not', () => {
		assert.deepEqual(declared_properties_of({ properties: DECLARED }), DECLARED);
		assert.isNull(declared_properties_of({ properties: DECLARED, properties_from_context: true }));
		assert.isNull(declared_properties_of({}));
	});

	it('sends declared_properties, never the context echo in self.properties', () => {
		const source = create_source(fake({ declared_properties: DECLARED }), 'get_data');
		assert.deepEqual(source.properties, DECLARED);
	});

	it('sends no properties when the instance declared none, whatever self.properties holds', () => {
		const source = create_source(fake({ declared_properties: null }), 'get_data');
		assert.notProperty(source, 'properties');
	});

	for (const [family, proto] of [
		['common', common.prototype],
		['area_common', area_common.prototype],
		['widget_common', widget_common.prototype],
	]) {
		it(`${family}.init: declared from creation options, null from a context`, async () => {
			const declared = Object.create(proto);
			await proto.init.call(declared, {
				model: 'area',
				tipo: 'dd1',
				mode: 'list',
				lang: 'lg-nolan',
				properties: DECLARED,
			});
			assert.deepEqual(declared.declared_properties, DECLARED);
			const from_context = Object.create(proto);
			await proto.init.call(from_context, {
				model: 'area',
				tipo: 'dd1',
				mode: 'list',
				lang: 'lg-nolan',
				properties: ECHO,
				properties_from_context: true,
			});
			assert.isNull(from_context.declared_properties);
		});
	}
});

describe('a start-served component page element (real server)', () => {
	// test2096 (section test2028): ontology state_of_component with a label key msg
	const TIPO = 'test2096';
	const SECTION_TIPO = 'test2028';

	const start_entry = async () => {
		const response = await data_manager.request({
			body: {
				action: 'start',
				prevent_lock: true,
				options: {
					search_obj: { tipo: TIPO, section_tipo: SECTION_TIPO, id: '1', mode: 'edit' },
					menu: false,
				},
			},
		});
		return (response.data?.context ?? []).find((item) => item.tipo === TIPO);
	};

	const get_data = (source) =>
		data_manager.request({
			body: { action: 'read', prevent_lock: true, source: { ...source, action: 'get_data' } },
		});

	it('its context properties are the EMITTED shape, and sending them back is refused (the breakage)', async () => {
		const entry = await start_entry();
		assert.isOk(entry, 'start must describe the component page element');
		assert.isOk(
			entry.properties?.state_of_component,
			'precondition: the echo carries state_of_component',
		);
		const response = await get_data({
			model: entry.model,
			tipo: TIPO,
			section_tipo: SECTION_TIPO,
			section_id: 1,
			mode: 'edit',
			lang: entry.lang || 'lg-nolan',
			properties: entry.properties,
		});
		assert.equal(response.error?.code, 'request.config_override_refused');
	});

	it('instantiate_page_element declares nothing, so its get_data source is served', async () => {
		const { instantiate_page_element } = await import('../../../core/page/js/page.js');
		const entry = await start_entry();
		const instance = await instantiate_page_element(
			{ id_variant: 'declared_properties_probe' },
			{
				...entry,
				id_variant: 'declared_properties_probe',
			},
		);
		try {
			assert.isNull(instance.declared_properties);
			const source = create_source(instance, 'get_data');
			assert.notProperty(source, 'properties');
			const response = await get_data(source);
			assert.notEqual(response.ok, false, `served: ${response.error?.code}`);
		} finally {
			await instance.destroy(true, true, true);
		}
	});
});
