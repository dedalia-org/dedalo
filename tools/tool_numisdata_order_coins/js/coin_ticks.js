// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * COIN_TICKS
 * What the curator has ticked in the coins mosaic and not stored yet, and the stored
 * Original / Copy status the tiles are drawn from.
 *
 * Both live on the coins PORTAL, not in the DOM: the row window releases the tiles far
 * from the screen and builds them again when they come back, so a tick kept only by its
 * radio was lost on the way (RDA-1065), and a status written only on a label went back to
 * the old one at the next sort (RDA-1184).
 */

/**
 * TICKS_OF
 * @param {Object} coins - the coins portal instance
 * @returns {Map<string, string>} section_id → 'original' | 'copy'
 */
const ticks_of = (coins) => {
	coins.coin_ticks = coins.coin_ticks ?? new Map();
	return coins.coin_ticks;
}; //end ticks_of

/**
 * SET_COIN_TICK
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @param {string|null} tick - 'original' | 'copy'; null: the coin is ticked no more
 * @returns {void}
 */
export const set_coin_tick = function (coins, section_id, tick) {
	if (tick === null) {
		ticks_of(coins).delete(String(section_id));
		return;
	}
	ticks_of(coins).set(String(section_id), tick);
}; //end set_coin_tick

/**
 * COIN_TICK
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @returns {string|null} 'original' | 'copy' | null
 */
export const coin_tick = function (coins, section_id) {
	return ticks_of(coins).get(String(section_id)) ?? null;
}; //end coin_tick

/**
 * TICKED_COINS
 * The coins of the page on screen ticked with `tick`, in the page's order, whether their
 * tile is built or not. A tick on another page is not in it: it cannot be seen here.
 * @param {Object} coins - the coins portal instance
 * @param {string} tick - 'original' | 'copy'
 * @returns {Array<Object>} [{section_id}]
 */
export const ticked_coins = function (coins, tick) {
	return (coins.data?.entries ?? [])
		.filter((entry) => coin_tick(coins, entry.section_id) === tick)
		.map((entry) => ({ section_id: entry.section_id }));
}; //end ticked_coins

/**
 * KEEP_COIN_INPUTS
 * The radios of the tile a coin has NOW: its last built one (a released tile is built again).
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @param {Object} inputs - {original, copy} radios
 * @returns {void}
 */
export const keep_coin_inputs = function (coins, section_id, inputs) {
	coins.coin_inputs = coins.coin_inputs ?? new Map();
	coins.coin_inputs.set(String(section_id), inputs);
}; //end keep_coin_inputs

/**
 * COIN_INPUTS
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @returns {Object|null} {original, copy} radios, null when its tile was never built
 */
export const coin_inputs = function (coins, section_id) {
	return coins.coin_inputs?.get(String(section_id)) ?? null;
}; //end coin_inputs

/**
 * COIN_STATUS_ITEM
 * The data item of the portal's datum that holds a coin's stored status.
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @param {string} tipo - the status component
 * @returns {Object|undefined}
 */
export const coin_status_item = function (coins, section_id, tipo) {
	return coins.datum.data.find(
		(item) => item.tipo === tipo && String(item.section_id) === String(section_id),
	);
}; //end coin_status_item

/**
 * KEEP_COIN_STATUS
 * Writes a status the server has just stored into the portal's datum, where every tile
 * built from now on reads it.
 * @param {Object} coins - the coins portal instance
 * @param {string|number} section_id - the coin
 * @param {Object} context - the status component's context {tipo, section_tipo}
 * @param {Object} locator - the stored value {section_id, section_tipo}
 * @returns {void}
 */
export const keep_coin_status = function (coins, section_id, context, locator) {
	const item = coin_status_item(coins, section_id, context.tipo);
	if (item) {
		item.entries = [locator];
		return;
	}
	coins.datum.data.push({
		tipo: context.tipo,
		section_tipo: context.section_tipo,
		section_id: section_id,
		entries: [locator],
	});
}; //end keep_coin_status

// @license-end
