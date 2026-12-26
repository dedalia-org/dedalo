/**
 * Does a geolocation's `lib_data` hold hand-drawn geometry? At least one layer with at least one
 * feature. Layers with none are editor state — a geo tag inserted before anything is drawn, or a
 * layer whose shapes were all erased — and say nothing about the record.
 *
 * ONE predicate for the import and the three publication paths (parser_geo::geojson,
 * get_geojson_data, the standalone atom): get_geojson_data asked only whether a layer EXISTED,
 * so it published an empty map in place of the record's own point (RDA-1394).
 */
export function hasDrawnFeatures(libData: unknown): boolean {
	if (!Array.isArray(libData)) return false;
	return libData.some((layer) => {
		const features = (layer as { layer_data?: { features?: unknown } } | null)?.layer_data
			?.features;
		return Array.isArray(features) && features.length > 0;
	});
}
