/**
 * Per-file unit preparation, transaction runner, and batch loop for `importFiles`.
 * Acyclic DAG leaf: imports only `./import_files_plan.ts`, `./filename_grammar.ts`, and core leaves.
 */

import { constants, existsSync, rmSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { basename, join, parse } from 'node:path';
import type { DdDate } from '../../../src/core/concepts/dd_date_time.ts';
import { withTransaction } from '../../../src/core/db/postgres.ts';
import { DedaloError } from '../../../src/core/errors/dedalo_error.ts';
import { sanitizeSegment, stagingDir } from '../../../src/core/media/ingest/add_file.ts';
import {
	deleteStagedFile,
	resolveStagedName,
} from '../../../src/core/media/ingest/staged_files.ts';
import {
	type FileProcessor,
	type FileProcessorOutput,
	getFileProcessor,
} from '../../../src/core/tools/import_files_match.ts';
import { parseFilename } from './filename_grammar.ts';
import {
	decodeImportFileName,
	forgetBornInRun,
	type ImportBorn,
	type ImportDdoEntry,
	type ImportFileEntry,
	type ImportFileHost,
	type ImportFileOps,
	type ImportFileUnit,
	type ImportMediaDestination,
	type ImportRunConfig,
	type ImportRunState,
	markBornInRun,
	planImportHost,
	publishImportSettled,
	resolveImportExtension,
} from './import_files_plan.ts';

interface ResolvedPortal {
	tipo: string;
	sectionTipo: string;
	target: string;
}

/** Resolve one macrotask turn between two files (RCZ-009). */
function nextFileTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

async function assertHostComponent(
	ops: ImportFileOps,
	host: ImportFileHost,
	componentSectionTipo: string,
	componentTipo: string,
): Promise<void> {
	if (host.kind === 'existing') {
		await ops.assertWritableComponent(componentSectionTipo, host.id, componentTipo);
		return;
	}
	await ops.assertCreatableComponent(componentSectionTipo, componentTipo);
}

async function unitMediaDate(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	mediaFilePath: string,
	dates: Map<string, DdDate | null>,
): Promise<DdDate | null | undefined> {
	if (cfg.ddoMap.length === 0 || !cfg.writesTargetDate) return undefined;
	return ops.mediaDateOf(mediaFilePath, cfg.targetComponentModel, dates);
}

function findPortalDdo(
	cfg: ImportRunConfig,
	state: ImportRunState,
	resolvedFileName: string,
	componentOption: string | undefined,
): ImportDdoEntry | null {
	if (cfg.importMode !== 'section') {
		return { tipo: cfg.componentTipo, section_tipo: cfg.sectionTipo };
	}
	const optionTipo = String(componentOption ?? '');
	const found = cfg.ddoMap.find(
		(ddo) => ddo.role === 'component_option' && ddo.tipo === optionTipo,
	);
	if (found === undefined) {
		state.errors.push(
			`${resolvedFileName}: empty target_ddo for role "component_option" and tipo "${optionTipo}"`,
		);
		return null;
	}
	return found.section_tipo === 'self' ? { ...found, section_tipo: cfg.sectionTipo } : found;
}

async function resolveConfiguredPortal(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	host: ImportFileHost,
	resolvedFileName: string,
	componentOption: string | undefined,
): Promise<ResolvedPortal | null | 'skip'> {
	const portalDdo = findPortalDdo(cfg, state, resolvedFileName, componentOption);
	if (portalDdo === null) return 'skip';
	const portalTipo = String(portalDdo.tipo ?? '');
	const portalSectionTipo = String(portalDdo.section_tipo ?? '');
	if (portalSectionTipo !== cfg.sectionTipo) {
		state.errors.push(
			`${resolvedFileName}: component_option '${portalTipo}' lives in '${portalSectionTipo}', not in the caller section '${cfg.sectionTipo}'`,
		);
		return 'skip';
	}
	const portalTarget = await requirePortalTarget(ops, portalTipo, portalSectionTipo, portalDdo);
	await ops.assertPortalTargetWritable(portalTarget);
	await assertHostComponent(ops, host, portalSectionTipo, portalTipo);
	return { tipo: portalTipo, sectionTipo: portalSectionTipo, target: portalTarget };
}

async function requirePortalTarget(
	ops: ImportFileOps,
	portalTipo: string,
	portalSectionTipo: string,
	portalDdo?: ImportDdoEntry,
): Promise<string> {
	const target =
		portalDdo?.target_section_tipo ??
		(await ops.portalTargetSectionTipo(portalTipo, portalSectionTipo));
	if (target == null || target === '') {
		throw new DedaloError('tool.unsupported_target', {
			coordinates: { tool: 'tool_import_files', tipo: portalTipo },
			message: `cannot resolve the portal target section for '${portalTipo}' (no target_section_tipo and no resolvable request_config)`,
		});
	}
	return target;
}

async function writeUnitWithOptionalPortal(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	hostId: number,
	run: number | null,
	born: ImportBorn,
	linked: ResolvedPortal | null,
	fileName: string,
	mediaFilePath: string,
	mediaDate: DdDate | null | undefined,
): Promise<ImportMediaDestination> {
	let destination: ImportMediaDestination = { sectionTipo: cfg.sectionTipo, sectionId: hostId };
	if (linked !== null) {
		await ops.assertWritableComponent(linked.sectionTipo, hostId, linked.tipo);
		const child = await ops.addPortalChild(
			linked.tipo,
			linked.sectionTipo,
			hostId,
			linked.target,
			run,
		);
		born(linked.target, child);
		destination = { sectionTipo: linked.target, sectionId: child };
	}
	if (cfg.ddoMap.length > 0) {
		await ops.setRoles({
			targetSectionTipo: destination.sectionTipo,
			targetSectionId: destination.sectionId,
			sectionId: hostId,
			currentFileName: fileName,
			mediaFilePath,
			mediaDate,
			bulkProcessId: run,
		});
	}
	return destination;
}

async function prepareResolvedUnit(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	resolvedFileName: string,
	resolvedTmpName: string,
	resolvedExtension: string,
	resolvedKeyDir: string,
	host: ImportFileHost,
	componentOption: string | undefined,
	dates: Map<string, DdDate | null>,
): Promise<ImportFileUnit | null> {
	let portal: ResolvedPortal | null = null;
	if (cfg.ddoMap.length > 0 && cfg.importMode !== 'section_resource') {
		const resolved = await resolveConfiguredPortal(
			cfg,
			state,
			ops,
			host,
			resolvedFileName,
			componentOption,
		);
		if (resolved === 'skip') return null;
		portal = resolved;
	} else {
		await assertHostComponent(ops, host, cfg.sectionTipo, cfg.targetComponentTipo);
	}
	const mediaFilePath = join(
		stagingDir(ops.userId, resolvedKeyDir),
		sanitizeSegment(resolvedTmpName),
	);
	const mediaDate = await unitMediaDate(cfg, ops, mediaFilePath, dates);
	return buildResolvedUnit(
		cfg,
		ops,
		portal,
		resolvedFileName,
		resolvedTmpName,
		resolvedExtension,
		resolvedKeyDir,
		mediaFilePath,
		mediaDate,
	);
}

function buildResolvedUnit(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	linked: ResolvedPortal | null,
	fileName: string,
	tmpName: string,
	extension: string,
	keyDir: string,
	mediaFilePath: string,
	mediaDate: DdDate | null | undefined,
): ImportFileUnit {
	return {
		fileName,
		linksPortal: linked !== null,
		write: (hostId, run, born) =>
			writeUnitWithOptionalPortal(
				cfg,
				ops,
				hostId,
				run,
				born,
				linked,
				fileName,
				mediaFilePath,
				mediaDate,
			),
		writeRehearsed: async (hostId) => {
			if (linked !== null) throw ops.portalUnitNotRehearsable(fileName);
			const destination: ImportMediaDestination = {
				sectionTipo: cfg.sectionTipo,
				sectionId: hostId,
			};
			if (cfg.ddoMap.length > 0) {
				await ops.rehearseAndPersistRoles({
					targetSectionTipo: destination.sectionTipo,
					targetSectionId: destination.sectionId,
					sectionId: hostId,
					currentFileName: fileName,
					mediaFilePath,
					mediaDate,
				});
			}
			return destination;
		},
		ingest: (dest) =>
			ops.ingest(dest.sectionTipo, dest.sectionId, keyDir, tmpName, extension, fileName),
	};
}

async function preparePortalUnit(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	outputFileName: string,
	outputTmpName: string,
	extension: string,
	keyDir: string,
	portalComponentTipo: string,
	host: ImportFileHost,
	sourceFileName: string,
	sourceFilePath: string,
	dates: Map<string, DdDate | null>,
): Promise<ImportFileUnit> {
	const portalTarget = await requirePortalTarget(ops, portalComponentTipo, cfg.sectionTipo);
	await ops.assertPortalTargetWritable(portalTarget);
	await assertHostComponent(ops, host, cfg.sectionTipo, portalComponentTipo);
	const mediaDate = await unitMediaDate(cfg, ops, sourceFilePath, dates);
	const linked: ResolvedPortal = {
		tipo: portalComponentTipo,
		sectionTipo: cfg.sectionTipo,
		target: portalTarget,
	};
	return {
		fileName: outputFileName,
		linksPortal: true,
		write: (hostId, run, born) =>
			writeUnitWithOptionalPortal(
				cfg,
				ops,
				hostId,
				run,
				born,
				linked,
				sourceFileName,
				sourceFilePath,
				mediaDate,
			),
		writeRehearsed: async () => {
			throw ops.portalUnitNotRehearsable(outputFileName);
		},
		ingest: (dest) =>
			ops.ingest(
				dest.sectionTipo,
				dest.sectionId,
				keyDir,
				outputTmpName,
				extension,
				outputFileName,
			),
	};
}

async function ingestUnitReported(
	state: ImportRunState,
	ops: ImportFileOps,
	unit: ImportFileUnit,
	destination: ImportMediaDestination,
): Promise<boolean> {
	try {
		await unit.ingest(destination);
		return true;
	} catch (error) {
		state.errors.push(ops.reportFileFailure(unit.fileName, error));
		return false;
	}
}

async function runExistingRehearsedUnits(
	state: ImportRunState,
	ops: ImportFileOps,
	hostId: number,
	units: readonly ImportFileUnit[],
	onIngested: () => void,
): Promise<number> {
	let failed = 0;
	for (const unit of units) {
		const destination = await unit.writeRehearsed(hostId);
		if (!(await ingestUnitReported(state, ops, unit, destination))) failed += 1;
		else onIngested();
	}
	return failed;
}

async function runImportFile(
	state: ImportRunState,
	ops: ImportFileOps,
	host: ImportFileHost,
	units: readonly ImportFileUnit[],
	onIngested: () => void,
): Promise<number> {
	if (host.kind === 'existing' && units.every((unit) => !unit.linksPortal)) {
		return runExistingRehearsedUnits(state, ops, host.id, units, onIngested);
	}
	const run = await ops.ensureRunId();
	const births: [string, number][] = [];
	const born: ImportBorn = (tipo, id) => {
		births.push([tipo, id]);
		markBornInRun(state, tipo, id);
	};
	const { hostId, written } = await commitFileUnitsTx(state, host, units, run, born, births);
	if (host.kind === 'planned') host.committed(hostId);
	return ingestWrittenUnits(state, ops, written, onIngested);
}

async function commitFileUnitsTx(
	state: ImportRunState,
	host: ImportFileHost,
	units: readonly ImportFileUnit[],
	run: number | null,
	born: ImportBorn,
	births: [string, number][],
): Promise<{
	hostId: number;
	written: Array<{ unit: ImportFileUnit; destination: ImportMediaDestination }>;
}> {
	let hostId = 0;
	const written: Array<{ unit: ImportFileUnit; destination: ImportMediaDestination }> = [];
	try {
		await withTransaction(async () => {
			hostId = host.kind === 'existing' ? host.id : await host.create(run, born);
			for (const unit of units) {
				written.push({ unit, destination: await unit.write(hostId, run, born) });
			}
		});
	} catch (error) {
		for (const [tipo, id] of births) forgetBornInRun(state, tipo, id);
		throw error;
	}
	return { hostId, written };
}

async function ingestWrittenUnits(
	state: ImportRunState,
	ops: ImportFileOps,
	written: ReadonlyArray<{ unit: ImportFileUnit; destination: ImportMediaDestination }>,
	onIngested: () => void,
): Promise<number> {
	let failed = 0;
	for (const { unit, destination } of written) {
		if (!(await ingestUnitReported(state, ops, unit, destination))) failed += 1;
		else onIngested();
	}
	return failed;
}

function isMatchMode(cfg: ImportRunConfig): boolean {
	return (
		cfg.targetDdoComponent !== null &&
		(cfg.importMode === 'section' || cfg.importMode === 'section_resource') &&
		(cfg.nameMode === 'match' || cfg.nameMode === 'match_freename')
	);
}

async function authorizeMatchedImportFile(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	plan: ReadonlyArray<{
		targetSectionId: number;
		tmpName: string;
		fileName: string;
		isLast: boolean;
	}>,
	targetSectionTipo: string,
	stagedOriginalPath: string,
): Promise<DdDate | null | undefined> {
	const fileDate = cfg.writesTargetDate
		? await ops.mediaDateOf(stagedOriginalPath, cfg.targetComponentModel, new Map())
		: undefined;
	const rehearsals = [];
	for (const step of plan) {
		await ops.assertRecord(targetSectionTipo, step.targetSectionId);
		await ops.assertWritableComponent(
			targetSectionTipo,
			step.targetSectionId,
			cfg.targetComponentTipo,
		);
		const writes = await ops.authorizeRoleWritesForTarget(targetSectionTipo, step.targetSectionId);
		rehearsals.push({ writes, fileName: step.fileName, stagedOriginalPath, mediaDate: fileDate });
	}
	await ops.rehearseRoleBatch(rehearsals);
	return fileDate;
}

async function processMatchedImportFile(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	file: ImportFileEntry,
	parsedSectionId: string | null | undefined,
	fileName: string,
	tmpName: string,
	extension: string,
	keyDir: string,
): Promise<void> {
	const targetSectionTipo = String(cfg.targetDdoComponent?.section_tipo ?? '');
	const filenameDdo = cfg.ddoMap.find(
		(ddo) => ddo.role === 'target_filename' && ddo.section_tipo === targetSectionTipo,
	);
	const matches = await ops.matchTargets(file.section_id, {
		parsedSectionId,
		fileName,
		targetSectionTipo,
		filenameTipo: String(filenameDdo?.tipo ?? ''),
	});
	const plan = ops.buildCopyPlan(matches, fileName, tmpName);
	const dir = stagingDir(ops.userId, keyDir);
	const stagedOriginalPath = join(dir, sanitizeSegment(tmpName));
	if (plan.length > 1 && !existsSync(stagedOriginalPath)) throw ops.stagedFileMissing(fileName);
	const fileDate = await authorizeMatchedImportFile(
		cfg,
		ops,
		plan,
		targetSectionTipo,
		stagedOriginalPath,
	);
	await executeMatchedPlan(
		cfg,
		ops,
		plan,
		dir,
		targetSectionTipo,
		keyDir,
		tmpName,
		extension,
		fileName,
		stagedOriginalPath,
		fileDate,
	);
	recordMatchedOutcome(state, fileName, plan.length);
}

/** The names tried for one target's copy before the file is reported as failed. */
const COPY_NAME_TRIES = 1000;

/**
 * One target's copy of the staged file, under a staged name NOTHING holds: `proposal`, else
 * `<stem>-<n>.<ext>`. `<stem>_<id>.<ext>` is a name the operator may have uploaded in the
 * same batch, and the copy was written over it (RDA-700). ASYNCHRONOUS: a master can be
 * gigabytes, and a synchronous copy stops every other request (RDA-1616).
 */
async function copyStagedForTarget(
	dir: string,
	tmpName: string,
	proposal: string,
): Promise<string> {
	const source = join(dir, sanitizeSegment(tmpName));
	const { name, ext } = parse(sanitizeSegment(proposal));
	for (let n = 0; n < COPY_NAME_TRIES; n++) {
		const candidate = n === 0 ? `${name}${ext}` : `${name}-${n}${ext}`;
		try {
			await copyFile(source, join(dir, candidate), constants.COPYFILE_EXCL);
			return candidate;
		} catch (error) {
			// swallow:probe a taken name is skipped; any other failure is the file's own
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
		}
	}
	throw new DedaloError('resource.conflict', {
		message: `no free staged name for ${proposal}`,
		coordinates: { tool: 'tool_import_files' },
	});
}

/** Ingest one target's own copy; a refused ingest returns the bytes to staging, so the copy goes. */
async function ingestTargetCopy(
	dir: string,
	tmpName: string,
	proposal: string,
	ingest: (stagedName: string) => Promise<void>,
): Promise<void> {
	const copy = await copyStagedForTarget(dir, tmpName, proposal);
	try {
		await ingest(copy);
	} catch (error) {
		rmSync(join(dir, copy), { force: true });
		throw error;
	}
}

async function executeMatchedPlan(
	cfg: ImportRunConfig,
	ops: ImportFileOps,
	plan: ReadonlyArray<{
		targetSectionId: number;
		tmpName: string;
		fileName: string;
		isLast: boolean;
	}>,
	dir: string,
	targetSectionTipo: string,
	keyDir: string,
	tmpName: string,
	extension: string,
	fileName: string,
	stagedOriginalPath: string,
	fileDate: DdDate | null | undefined,
): Promise<void> {
	for (const step of plan) {
		const ingest = (stagedName: string): Promise<void> =>
			ops.ingest(targetSectionTipo, step.targetSectionId, keyDir, stagedName, extension, fileName);
		if (step.isLast) await ingest(tmpName);
		else await ingestTargetCopy(dir, tmpName, step.tmpName, ingest);
		await ops.setRoles({
			targetSectionTipo,
			targetSectionId: step.targetSectionId,
			sectionId: cfg.callerSectionId,
			currentFileName: step.fileName,
			mediaFilePath: stagedOriginalPath,
			mediaDate: fileDate,
			bulkProcessId: ops.ensureRunId,
		});
	}
}

function recordMatchedOutcome(state: ImportRunState, fileName: string, matchCount: number): void {
	if (matchCount === 0) {
		state.errors.push(`${fileName}: no target record matched`);
		return;
	}
	state.imported += 1;
	state.filesProcessed += 1;
}

async function prepareProcessorUnits(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	outputs: readonly FileProcessorOutput[],
	keyDir: string,
	host: ImportFileHost,
	fileName: string,
	sourcePath: string,
	componentOption: string | undefined,
): Promise<ImportFileUnit[]> {
	const dates = new Map<string, DdDate | null>();
	const units: ImportFileUnit[] = [];
	for (const output of outputs) {
		// The OUTPUT's own format, not the upload's (a split bmp gives two tif faces), and
		// refused here when the ingest would refuse it: no record is written yet (RDA-1707).
		const extension = ops.outputExtension(output.tmpName);
		const unit =
			output.portalComponentTipo !== undefined
				? await preparePortalUnit(
						cfg,
						ops,
						output.fileName,
						output.tmpName,
						extension,
						keyDir,
						output.portalComponentTipo,
						host,
						fileName,
						sourcePath,
						dates,
					)
				: await prepareResolvedUnit(
						cfg,
						state,
						ops,
						output.fileName,
						output.tmpName,
						extension,
						keyDir,
						host,
						componentOption,
						dates,
					);
		if (unit !== null) units.push(unit);
	}
	return units;
}

/** What a processor staged; a refused split staged nothing to import. */
function stagedOutputs(
	outcome: Awaited<ReturnType<FileProcessor>>,
): readonly FileProcessorOutput[] {
	return outcome.ok ? (outcome.outputs ?? []) : [];
}

/** The files one processor staged, or null when it made none (the reason is reported). */
async function runFileProcessor(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	processor: FileProcessor,
	source: {
		processorName: string;
		fileName: string;
		sourcePath: string;
		keyDir: string;
		sectionId: number | null;
	},
): Promise<readonly FileProcessorOutput[] | null> {
	const outcome = await processor({
		file_name: source.fileName,
		file_path: source.sourcePath,
		user_id: ops.userId,
		key_dir: source.keyDir,
		section_tipo: cfg.sectionTipo,
		section_id: source.sectionId,
		tool_config: cfg.toolConfig,
		file_processor_properties: cfg.toolConfig.file_processor ?? [],
		custom_target_quality: cfg.customTargetQuality ?? null,
		components_temp_data: cfg.componentsTempData,
	});
	const outputs = stagedOutputs(outcome);
	if (outputs.length === 0) {
		state.errors.push(
			`${source.fileName}: ${outcome.message || `file_processor '${source.processorName}' produced no output`}`,
		);
		return null;
	}
	return outputs;
}

async function processProcessorImportFile(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	file: ImportFileEntry,
	fileName: string,
	tmpName: string,
	keyDir: string,
): Promise<void> {
	const processorName = String(file.file_processor);
	const processor = getFileProcessor(processorName);
	if (processor === null) {
		state.errors.push(
			`${fileName}: file_processor '${processorName}' is not a registered processor`,
		);
		return;
	}
	const host = await planImportHost(cfg, state, ops, fileName, file.section_id);
	if (host === null) return;
	const sourcePath = join(stagingDir(ops.userId, keyDir), sanitizeSegment(tmpName));
	const outputs = await runFileProcessor(cfg, state, ops, processor, {
		processorName,
		fileName,
		sourcePath,
		keyDir,
		sectionId: host.kind === 'existing' ? host.id : null,
	});
	if (outputs === null) return;
	try {
		await importProcessorOutputs(
			cfg,
			state,
			ops,
			outputs,
			processorName,
			file,
			fileName,
			keyDir,
			host,
			sourcePath,
		);
	} finally {
		// An ingested output has left the staging folder. One left behind came back as a
		// ready row, and the next Import made a record of it (RDA-1642).
		const source = basename(sourcePath);
		removeStagedProcessorOutputs(
			ops.userId,
			keyDir,
			outputs.filter((output) => sanitizeSegment(output.tmpName) !== source),
		);
	}
}

/**
 * Remove the files a processor STAGED that no ingest took: after a refused or failed split
 * here, and after the standalone `file_processor` action, which cannot ingest them. Anything
 * we cannot remove is left for the staging sweeper; the refusal is the point.
 */
export function removeStagedProcessorOutputs(
	userId: number,
	keyDir: string,
	outputs: readonly FileProcessorOutput[],
): void {
	if (keyDir === '') return;
	try {
		const dir = stagingDir(userId, keyDir);
		for (const output of outputs) {
			rmSync(join(dir, sanitizeSegment(output.tmpName)), { force: true });
		}
	} catch {
		// swallow:cleanup unreachable staged processor outputs are left for the sweeper
	}
}

async function importProcessorOutputs(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	outputs: readonly FileProcessorOutput[],
	processorName: string,
	file: ImportFileEntry,
	fileName: string,
	keyDir: string,
	host: ImportFileHost,
	sourcePath: string,
): Promise<void> {
	const units = await prepareProcessorUnits(
		cfg,
		state,
		ops,
		outputs,
		keyDir,
		host,
		fileName,
		sourcePath,
		file.component_option,
	);
	const written = await executeProcessorUnits(state, ops, host, units, fileName, processorName);
	// The outputs took the photo's place: left staged, it came back as a ready row and a
	// second Import made its records again (RDA-728). Any output missing keeps it.
	if (written === outputs.length) {
		deleteStagedFile(ops.userId, keyDir, basename(sourcePath));
	}
}

/** Write and ingest one upload's outputs; how many of `units` were imported. */
async function executeProcessorUnits(
	state: ImportRunState,
	ops: ImportFileOps,
	host: ImportFileHost,
	units: readonly ImportFileUnit[],
	fileName: string,
	processorName: string,
): Promise<number> {
	let produced = 0;
	const failed =
		units.length > 0
			? await runImportFile(state, ops, host, units, () => {
					state.imported += 1;
					produced += 1;
				})
			: 0;
	if (produced > 0) state.filesProcessed += 1;
	else if (failed === 0) {
		state.errors.push(
			`${fileName}: file_processor '${processorName}' produced no importable output`,
		);
	}
	return produced;
}

async function processSingleImportFile(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	file: ImportFileEntry,
	fileName: string,
): Promise<void> {
	const keyDir = String(file.key_dir ?? cfg.optionsKeyDir);
	const tmpName = resolveStagedName(
		stagingDir(ops.userId, keyDir),
		fileName,
		typeof file.tmp_name === 'string' ? file.tmp_name : null,
	);
	const parsed = parseFilename(fileName);
	const extension = resolveImportExtension(file.extension, parsed.extension ?? undefined, fileName);
	if (file.file_processor) {
		await processProcessorImportFile(cfg, state, ops, file, fileName, tmpName, keyDir);
		return;
	}
	if (isMatchMode(cfg)) {
		await processMatchedImportFile(
			cfg,
			state,
			ops,
			file,
			parsed.section_id,
			fileName,
			tmpName,
			extension,
			keyDir,
		);
		return;
	}
	await processPlainImportFile(cfg, state, ops, file, fileName, tmpName, extension, keyDir);
}

async function processPlainImportFile(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
	file: ImportFileEntry,
	fileName: string,
	tmpName: string,
	extension: string,
	keyDir: string,
): Promise<void> {
	const host = await planImportHost(cfg, state, ops, fileName, file.section_id);
	if (host === null) return;
	const unit = await prepareResolvedUnit(
		cfg,
		state,
		ops,
		fileName,
		tmpName,
		extension,
		keyDir,
		host,
		file.component_option,
		new Map(),
	);
	if (unit === null) return;
	await runImportFile(state, ops, host, [unit], () => {
		state.imported += 1;
		state.filesProcessed += 1;
	});
}

/** Run every file in `cfg.filesData` with turn yielding, cancellation, reporting, and progress. */
export async function runImportBatch(
	cfg: ImportRunConfig,
	state: ImportRunState,
	ops: ImportFileOps,
): Promise<void> {
	for (const file of cfg.filesData) {
		await nextFileTurn();
		if (ops.signal?.aborted) {
			state.errors.push(`Import cancelled after ${state.counter} of ${state.totalFiles} files`);
			state.filesNotReached = cfg.filesData
				.slice(state.counter)
				.map((left) => String(left.tmp_name ?? left.name ?? ''));
			break;
		}
		const fileStartedAt = Date.now();
		state.counter++;
		const fileName = decodeImportFileName(String(file.name ?? ''));
		try {
			await processSingleImportFile(cfg, state, ops, file, fileName);
		} catch (error) {
			state.errors.push(ops.reportFileFailure(fileName, error));
		} finally {
			publishImportSettled(state, ops, fileName, fileStartedAt);
		}
	}
}
