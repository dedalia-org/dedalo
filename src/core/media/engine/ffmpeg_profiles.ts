/**
 * FFMPEG ENCODE PROFILES — the 37 PHP settings files as ONE typed data table, plus
 * the 7 combinations PHP never had a file for and the upright and square shapes.
 *
 * PHP `require`s core/media_engine/lib/ffmpeg_settings/<setting_name>.php to
 * inject flat variables ($vb,$s,$g,$vcodec,$progresivo,$gammma,$force,$ar,$ab,
 * $ac,$acodec,$target_path) into Ffmpeg::build_av_alternate_command's scope.
 * We port each file's variable values verbatim (engineering/MEDIA_SPEC.md §4.2/§9).
 *
 * `setting_name = <quality>_<standard>_<aspect>` where standard ∈ {pal,ntsc}
 * (from source fps: ≥29 → ntsc) and aspect ∈ {16x9,4x3} (from display aspect).
 * Aspect/standard tokens are omitted for the audio tiers. Only the tiers in the
 * DEDALO_AV_AR_QUALITY ladder (1080/720/576/404/240/audio) are reachable via
 * get_setting_name; the extra files (288/480/1080i/1080p) are ported for
 * fidelity but never selected by the standard ladder.
 *
 * THE LADDER IS TOTAL (RDA-080): every ladder quality has a profile for every
 * standard × aspect a source can resolve to. PHP lacked 4x3 for 1080 and 720, and
 * for 576 and 404 in ntsc (a 4:3 source at 30 fps got no web version), and 576 ntsc
 * with no aspect. They take their tier's bitrates and height, with the 4:3 width.
 * PHP knew only landscape: an upright or square video was squeezed into the 4:3 frame. Its
 * shapes (1x1, 3x4, 9x16) take their tier's settings with the tier's number as the SHORT
 * side, so an upright 404 is 404x720 — the 16:9 frame turned.
 *
 * The `gammma` lutyuv string uses the shared coefficients (y=0.97,u=1.01,v=0.98)
 * — the PHP `$gammma` triple-m typo lives only in PHP.
 *
 * DIVERGENCE from PHP (deliberate, 2026-10-02): PHP passed `$progresivo`
 * ('-vf yadif') and `$gammma` ('-vf lutyuv=…') as TWO `-vf` options. ffmpeg
 * keeps only the LAST `-vf` per output stream ("Multiple -filter/-af/-vf options
 * specified … only the last option … will be used"), so yadif was silently
 * dropped and interlaced sources were never deinterlaced. A profile now carries
 * its filters as ONE ordered chain (`videoFilters`, deinterlace first) and the
 * argv builders emit exactly one `-vf <a>,<b>` (`engine/ffmpeg.ts:videoFilterArgv`).
 */

/** One encode profile (the variables PHP's settings file injects). */
export interface FfmpegProfile {
	/** The setting_name / filename stem (e.g. '404_pal_16x9', 'audio'). */
	readonly name: string;
	/** Video bitrate (-b:v / -vb), e.g. '1024k'. Null for audio-only tiers. */
	readonly videoBitrate: string | null;
	/** Output scale WxH (-s), e.g. '720x404'. Null for audio-only tiers. */
	readonly scale: string | null;
	/** GOP / keyframe interval (-g). Null for audio-only tiers. */
	readonly gop: number | null;
	/** Video codec (-vcodec). Null for audio-only tiers. */
	readonly videoCodec: string | null;
	/**
	 * The video filter chain, in application order: `yadif` (deinterlace —
	 * absent on the 1080i tiers) then the lutyuv gamma. Bare filter specs, never
	 * '-vf' fragments: the argv builder joins them into ONE `-vf` (ffmpeg honours
	 * only the last `-vf` given). Empty for the audio tiers and the legacy 288.
	 */
	readonly videoFilters: readonly string[];
	/** Container format (-f). */
	readonly force: string;
	/** Audio sample rate (-ar). Null → the audio branch hardcodes it. */
	readonly audioRate: number | null;
	/** Audio bitrate (-ab). Null → the audio branch hardcodes it. */
	readonly audioBitrate: string | null;
	/** Audio channels (-ac). Null → the audio branch hardcodes it. */
	readonly audioChannels: number | null;
	/** Preferred AAC encoder hint (get_audio_codec MAY override at runtime). */
	readonly audioCodec: string | null;
	/** Quality sub-directory label ($target_path). */
	readonly targetPath: string;
}

/**
 * The shared lutyuv gamma filter spec (coefficients uniform across every video
 * profile). A bare filter spec — no '-vf', no shell quotes.
 */
const GAMMA_FILTER = 'lutyuv=u=gammaval(1.01):v=gammaval(0.98):y=gammaval(0.97)';
/** The deinterlace filter spec (PHP `$progresivo`, minus its '-vf'). */
const YADIF = 'yadif=deint=interlaced';

/** Build a standard video profile (the shared gamma + libx264 defaults). */
function videoProfile(
	name: string,
	videoBitrate: string,
	scale: string,
	gop: number,
	audioRate: number,
	audioBitrate: string,
	audioChannels: number,
	targetPath: string,
	deinterlace = true,
): FfmpegProfile {
	return {
		name,
		videoBitrate,
		scale,
		gop,
		videoCodec: 'libx264',
		videoFilters: deinterlace ? [YADIF, GAMMA_FILTER] : [GAMMA_FILTER],
		force: 'mp4',
		audioRate,
		audioBitrate,
		audioChannels,
		audioCodec: 'libvo_aacenc',
		targetPath,
	};
}

const LANDSCAPE_PROFILES: readonly FfmpegProfile[] = [
	// 1080 (progressive, standard ladder tier)
	videoProfile('1080_ntsc_16x9', '6656k', '1920x1080', 30, 44100, '160k', 2, '1080'),
	videoProfile('1080_ntsc_4x3', '6656k', '1440x1080', 30, 44100, '160k', 2, '1080'),
	videoProfile('1080_ntsc', '6656k', '1920x1080', 30, 44100, '160k', 2, '1080'),
	videoProfile('1080_pal_16x9', '6656k', '1920x1080', 25, 44100, '160k', 2, '1080'),
	videoProfile('1080_pal_4x3', '6656k', '1440x1080', 25, 44100, '160k', 2, '1080'),
	videoProfile('1080_pal', '6656k', '1920x1080', 25, 44100, '160k', 2, '1080'),
	// 1080i (interlaced — no deinterlace fragment) / 1080p — extra tiers, not in the ladder
	videoProfile('1080i_ntsc_16x9', '10496k', '1920x1080', 30, 44100, '256k', 2, '1080_full', false),
	videoProfile('1080i_ntsc', '10496k', '1920x1080', 30, 44100, '256k', 2, '1080_full', false),
	videoProfile('1080i_pal_16x9', '10496k', '1920x1080', 25, 44100, '256k', 2, '1080_full', false),
	videoProfile('1080i_pal', '10496k', '1920x1080', 25, 44100, '256k', 2, '1080_full', false),
	videoProfile('1080p_ntsc_16x9', '10496k', '1920x1080', 30, 44100, '256k', 2, '1080_full'),
	videoProfile('1080p_ntsc', '10496k', '1920x1080', 30, 44100, '256k', 2, '1080_full'),
	videoProfile('1080p_pal_16x9', '10496k', '1920x1080', 25, 44100, '256k', 2, '1080_full'),
	videoProfile('1080p_pal', '10496k', '1920x1080', 25, 44100, '256k', 2, '1080_full'),
	// 240
	videoProfile('240_ntsc_16x9', '384k', '428x240', 30, 24000, '28k', 1, '240'),
	videoProfile('240_ntsc_4x3', '384k', '320x240', 30, 24000, '28k', 1, '240'),
	videoProfile('240_ntsc', '384k', '428x240', 30, 24000, '28k', 1, '240'),
	videoProfile('240_pal_16x9', '384k', '428x240', 25, 24000, '28k', 1, '240'),
	videoProfile('240_pal_4x3', '384k', '320x240', 25, 24000, '28k', 1, '240'),
	videoProfile('240_pal', '384k', '428x240', 25, 24000, '28k', 1, '240'),
	// 288 (legacy: PHP file uses $b/$maxrate not $vb — carried as its effective values, target 'low')
	{
		name: '288_pal',
		videoBitrate: '256k',
		scale: '360x202',
		gop: 25,
		videoCodec: 'libx264',
		videoFilters: [],
		force: 'mp4',
		audioRate: 22050,
		audioBitrate: '32k',
		audioChannels: null,
		audioCodec: 'libvo_aacenc',
		targetPath: 'low',
	},
	// 404 (standard web default)
	videoProfile('404_ntsc_16x9', '1280k', '720x404', 30, 44100, '64k', 1, '404'),
	videoProfile('404_ntsc_4x3', '1280k', '540x404', 30, 44100, '64k', 1, '404'),
	videoProfile('404_ntsc', '1280k', '720x404', 30, 44100, '64k', 1, '404'),
	videoProfile('404_pal_16x9', '1024k', '720x404', 25, 44100, '64k', 1, '404'),
	videoProfile('404_pal_4x3', '1024k', '540x404', 25, 44100, '64k', 1, '404'),
	videoProfile('404_pal', '1024k', '720x404', 25, 44100, '64k', 1, '404'),
	// 480 (extra tier)
	videoProfile('480_ntsc_16x9', '1024k', '854x480', 30, 44100, '128k', 2, '480'),
	videoProfile('480_ntsc_4x3', '1024k', '640x480', 30, 44100, '128k', 2, '480'),
	videoProfile('480_ntsc', '1024k', '854x480', 30, 44100, '128k', 2, '480'),
	// 576
	videoProfile('576_ntsc_16x9', '1280k', '1024x576', 30, 44100, '128k', 2, '576'),
	videoProfile('576_ntsc_4x3', '1280k', '720x576', 30, 44100, '128k', 2, '576'),
	videoProfile('576_ntsc', '1280k', '1024x576', 30, 44100, '128k', 2, '576'),
	videoProfile('576_pal_16x9', '1536k', '1024x576', 25, 44100, '128k', 2, '576'),
	videoProfile('576_pal_4x3', '1536k', '720x576', 25, 44100, '128k', 2, '576'),
	videoProfile('576_pal', '1536k', '1024x576', 25, 44100, '128k', 2, '576'),
	// 720
	videoProfile('720_ntsc_16x9', '2968k', '1280x720', 30, 44100, '128k', 2, '720'),
	videoProfile('720_ntsc_4x3', '2968k', '960x720', 30, 44100, '128k', 2, '720'),
	videoProfile('720_ntsc', '2968k', '1280x720', 30, 44100, '128k', 2, '720'),
	videoProfile('720_pal_16x9', '2968k', '1280x720', 25, 44100, '128k', 2, '720'),
	videoProfile('720_pal_4x3', '2968k', '960x720', 25, 44100, '128k', 2, '720'),
	videoProfile('720_pal', '2968k', '1280x720', 25, 44100, '128k', 2, '720'),
	// audio-only tiers (video vars null; the audio branch hardcodes -ar/-ab/-ac)
	{
		name: 'audio',
		videoBitrate: null,
		scale: null,
		gop: null,
		videoCodec: null,
		videoFilters: [],
		force: 'mp4',
		audioRate: null,
		audioBitrate: null,
		audioChannels: null,
		audioCodec: null,
		targetPath: 'audio',
	},
	{
		name: 'audio_tr',
		videoBitrate: null,
		scale: null,
		gop: null,
		videoCodec: null,
		videoFilters: [],
		force: 'wav',
		audioRate: null,
		audioBitrate: null,
		audioChannels: null,
		audioCodec: null,
		targetPath: 'audio',
	},
];

/** The shape of the shown picture, as a setting_name token. */
export type AvAspect = '16x9' | '4x3' | '1x1' | '3x4' | '9x16';

/** The upright and square shapes as [token, long side ÷ short side]. */
const UPRIGHT_SHAPES: readonly (readonly [AvAspect, number])[] = [
	['1x1', 1],
	['3x4', 4 / 3],
	['9x16', 16 / 9],
];

/** The upright and square twins of a ladder tier's 16:9 profile. */
function uprightTwins(wide: FfmpegProfile): FfmpegProfile[] {
	const [longSide, shortSide] = (wide.scale as string).split('x').map(Number) as [number, number];
	return UPRIGHT_SHAPES.map(([aspect, ratio]) => {
		// 9:16 is the 16:9 frame turned — its own long side; x264 needs an even one.
		const height = aspect === '9x16' ? longSide : 2 * Math.round((shortSide * ratio) / 2);
		return {
			...wide,
			name: wide.name.replace(/16x9$/, aspect),
			scale: `${String(shortSide)}x${String(height)}`,
		};
	});
}

/** The tiers a source can be encoded to (the DEDALO_AV_AR_QUALITY video ladder). */
const LADDER_TIERS: ReadonlySet<string> = new Set(['1080', '720', '576', '404', '240']);

function isLadderWide({ name }: FfmpegProfile): boolean {
	return name.endsWith('_16x9') && LADDER_TIERS.has(name.split('_')[0] as string);
}

const PROFILE_LIST: readonly FfmpegProfile[] = [
	...LANDSCAPE_PROFILES,
	...LANDSCAPE_PROFILES.filter(isLadderWide).flatMap(uprightTwins),
];

const PROFILES: ReadonlyMap<string, FfmpegProfile> = new Map(PROFILE_LIST.map((p) => [p.name, p]));

/** Look up a profile by setting_name. Returns null when absent. */
export function getFfmpegProfile(name: string): FfmpegProfile | null {
	return PROFILES.get(name) ?? null;
}

/** All profile names (for the argv token-parity gate). */
export function ffmpegProfileNames(): string[] {
	return [...PROFILES.keys()];
}

/**
 * Compute the setting_name for a quality + source characteristics
 * (PHP Ffmpeg::get_setting_name :274). Audio tiers ignore standard/aspect.
 * standard = 'pal' | 'ntsc'; aspect = the shown picture's shape, null when unknown.
 */
export function settingName(
	quality: string,
	standard: 'pal' | 'ntsc',
	aspect: AvAspect | null,
): string {
	if (quality === 'audio' || quality === 'audio_tr') return quality;
	const parts = [quality, standard];
	if (aspect !== null) parts.push(aspect);
	return parts.join('_');
}
