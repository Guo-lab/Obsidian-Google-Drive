import { pushLargeFile, shouldUseLargeUpload } from './large-push';
import { loadSyncIgnore, isSyncIgnored, canDeleteSyncPath } from './sync-ignore';
import type ObsidianGoogleDrive from '../main';
import { Modal, Notice, Platform, setIcon, Setting, TFile, TFolder } from 'obsidian';
import { reconcileRemote } from './reconcile';
import { runPool, POOL_MAX_BYTES } from './upload-pool';
import {
	batchAsync,
	fileNameFromPath,
	folderMimeType,
	foldersToBatches,
	getSyncMessage,
	splitPath,
	unSplitPath,
} from './drive';
import { pull } from './pull';

export class ConfirmPushModal extends Modal {
	proceed: (res: boolean) => void;

	constructor(
		t: ObsidianGoogleDrive,
		initialOperations: [string, 'create' | 'delete' | 'modify'][],
		proceed: (res: boolean) => void,
	) {
		super(t.app);
		this.proceed = proceed;

		this.setTitle('Push confirmation');
		this.contentEl
			.createEl('p')
			.setText(
				'Do you want to push the following changes to Google Drive:',
			);
		const container = this.contentEl.createDiv();

		const render = (operations: typeof initialOperations) => {
			container.empty();
			operations.map(([path, op]) => {
				const div = container.createDiv();
				div.addClass('operation-container');

				const p = div.createEl('p');
				p.createEl('b').setText(
					`${(op[0] as string).toUpperCase()}${op.slice(1)}`,
				);
				p.createSpan().setText(`: ${path}`);

				if (Object.keys(t.settings.pendingUploads).some((pending) => pending === path || pending.startsWith(path + '/'))) {
					p.createSpan().setText(' (pending upload)');
					return;
				}

				if (
					op === 'delete' &&
					operations.some(([file]) => path.startsWith(file + '/'))
				) {
					return;
				}

				const btn = div.createDiv().createEl('button');
				setIcon(btn, 'trash-2');
				btn.onclick = async () => {
					const nestedFiles = operations
						.map(([file]) => file)
						.filter(
							(file) =>
								file.startsWith(path + '/') || file === path,
						);
					const proceed = await new Promise<boolean>((resolve) => {
						new ConfirmUndoModal(
							t,
							op,
							nestedFiles,
							resolve,
						).open();
					});

					if (!proceed) return;

					nestedFiles.forEach(
						(file) => delete t.settings.operations[file],
					);
					const newOperations = operations.filter(
						([file]) => !nestedFiles.includes(file),
					);
					if (!newOperations.length) return this.close();
					render(newOperations);
				};
			});
		};

		render(initialOperations);

		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Confirm')
					.setCta()
					.onClick(() => {
						proceed(true);
						this.close();
					}),
			);
	}

	onClose() {
		this.proceed(false);
	}
}

export class ConfirmUndoModal extends Modal {
	proceed: (res: boolean) => void;
	t: ObsidianGoogleDrive;
	filePathToId: Record<string, string>;

	constructor(
		t: ObsidianGoogleDrive,
		operation: 'create' | 'delete' | 'modify',
		files: string[],
		proceed: (res: boolean) => void,
	) {
		super(t.app);
		this.t = t;
		this.filePathToId = Object.fromEntries(
			Object.entries(this.t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		const operationMap = {
			create: 'creating',
			delete: 'deleting',
			modify: 'modifying',
		};

		this.setTitle('Undo confirmation');
		this.contentEl
			.createEl('p')
			.setText(
				`Are you sure you want to undo ${operationMap[operation]} the following file(s):`,
			);
		this.contentEl.createEl('ul').append(
			...files.map((file) => {
				const li = this.contentEl.createEl('li');
				li.addClass('operation-file');
				li.setText(file);
				return li;
			}),
		);
		this.proceed = proceed;
		new Setting(this.contentEl)
			.addButton((btn) =>
				btn.setButtonText('Cancel').onClick(() => this.close()),
			)
			.addButton((btn) =>
				btn
					.setButtonText('Confirm')
					.setCta()
					.onClick(async () => {
						btn.setDisabled(true);
						if (operation === 'delete') {
							await this.handleDelete(files);
						}
						if (operation === 'create') {
							await this.handleCreate(files[0] as string);
						}
						if (operation === 'modify') {
							await this.handleModify(files[0] as string);
						}
						proceed(true);
						this.close();
					}),
			);
	}

	onClose() {
		this.proceed(false);
	}

	async handleDelete(paths: string[]) {
		const files = await this.t.drive.searchFiles({
			include: ['id', 'mimeType', 'properties', 'modifiedTime'],
			matches: paths.map((path) => ({ properties: splitPath(path) })),
		});
		if (!files) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		const pathToFile = Object.fromEntries(
			files.map((file) => [unSplitPath(file.properties), file]),
		);

		const deletedFolders = paths.filter(
			(path) => pathToFile[path]?.mimeType === folderMimeType,
		);

		if (deletedFolders.length) {
			const batches = foldersToBatches(deletedFolders);

			for (const batch of batches) {
				await Promise.all(
					batch.map((folder) => this.t.createFolder(folder)),
				);
			}
		}

		const deletedFiles = paths.filter(
			(path) => pathToFile[path]?.mimeType !== folderMimeType,
		);

		await batchAsync(
			deletedFiles.map((path) => async () => {
				const onlineFile = await this.t.drive
					.getFile(this.filePathToId[path] as string)
					.arrayBuffer();
				if (!onlineFile) {
					new Notice(
						'An error occurred fetching Google Drive files.',
					);
					return;
				}
				return this.t.createFile(
					path,
					onlineFile,
					pathToFile[path]?.modifiedTime,
				);
			}),
		);
	}

	async handleCreate(path: string) {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!file) return;
		return this.t.deleteFile(file);
	}

	async handleModify(path: string) {
		const file = this.app.vault.getFileByPath(path);
		if (!file) return;

		const [onlineFile, metadata] = await Promise.all([
			this.t.drive
				.getFile(this.filePathToId[path] as string)
				.arrayBuffer(),
			this.t.drive.getFileMetadata(this.filePathToId[path] as string),
		]);
		if (!onlineFile || !metadata) {
			return new Notice('An error occurred fetching Google Drive files.');
		}
		return this.t.modifyFile(file, onlineFile, metadata.modifiedTime);
	}
}

export const push = async (
	t: ObsidianGoogleDrive,
	skipConfirmation = false,
) => {
	if (t.syncing) return;
	try { await loadSyncIgnore(t); } catch (error) {
		new Notice('Could not read sync exclusion rules. Sync cancelled.');
		console.error('Google Drive ignore rules could not be read', error);
		return;
	}
	const previewOperations = { ...t.settings.operations };
	for (const [path, pending] of Object.entries(t.settings.pendingUploads)) {
		if (!previewOperations[path]) previewOperations[path] = pending.fileId ? 'modify' : 'create';
	}
	const initialOperations = Object.entries(previewOperations).filter(([path, op]) =>
		!isSyncIgnored(t, path, op === 'delete' || !!t.app.vault.getFolderByPath(path)) &&
		(op !== 'delete' || canDeleteSyncPath(t, path))).sort(
		([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
	); // Alphabetical

	const { vault } = t.app;
	const adapter = vault.adapter;
	// A readable record of the last push, next to the plugin's data.
	const writePushLog = async (lines: string[] | null) => {
		try {
			const dir = t.manifest?.dir;
			if (!dir) return;
			const logPath = `${dir}/push-errors.log`;
			if (lines) await adapter.write(logPath, lines.join('\n') + '\n');
			else if (await adapter.exists(logPath)) await adapter.remove(logPath);
		} catch (error) {
			console.error('Google Drive push: could not write push-errors.log', error);
		}
	};
	const describeError = (error: unknown) =>
		error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error);

	const proceed =
		skipConfirmation ||
		(await new Promise<boolean>((resolve) => {
			new ConfirmPushModal(t, initialOperations, resolve).open();
		}));

	if (!proceed) return;

	const syncNotice = await t.startSync();
	const changedDuringPush = new Set<string>();
	let trackingPush = false;
	try {
		t.pushChangedPaths = changedDuringPush;
		trackingPush = true;
		await writePushLog([`Push started at ${new Date().toISOString()} and has not finished`]);
		for (const [path, pending] of Object.entries(t.settings.pendingUploads)) {
			if (isSyncIgnored(t, path, false) || !(vault.getFileByPath(path) instanceof TFile)) {
				throw new Error('A pending upload requires its original, included local file');
			}
			const expected = pending.fileId ? 'modify' : 'create';
			if (t.settings.operations[path] && t.settings.operations[path] !== expected) {
				throw new Error('A pending upload conflicts with a local operation');
			}
			t.settings.operations[path] = expected;
		}
		// Resolve pending sessions before pulling completed remote creates.
		for (const [path, pending] of Object.entries(t.settings.pendingUploads)) {
			await pushLargeFile(t, path, {}, pending.fileId);
		}
		if (changedDuringPush.size) throw new Error('Local files changed during upload recovery');
		// Pull may emit its own vault events.
		t.pushChangedPaths = undefined;
		if (!(await pull(t, true, syncNotice))) return;
		syncNotice.setMessage('Syncing: checking upload plan…');
		if (!(await t.drive.getRootFolderId(true))) {
			new Notice('Could not verify the Google Drive vault folder.');
			return;
		}

		t.pushChangedPaths = changedDuringPush;
		const allOperations = Object.entries(t.settings.operations);
		const operations = allOperations.filter(([path, op]) =>
			!isSyncIgnored(t, path, op === 'delete' || !!vault.getFolderByPath(path)) &&
			(op !== 'delete' || canDeleteSyncPath(t, path)));

		const deletes = operations.filter(([_, op]) => op === 'delete');
		const creates = operations.filter(([_, op]) => op === 'create');
		const modifies = operations.filter(([_, op]) => op === 'modify');

		const pathsToIds = Object.fromEntries(
			Object.entries(t.settings.driveIdToPath).map(([id, path]) => [
				path,
				id,
			]),
		);

		const configOnDrive = await t.drive.searchFiles({
			include: ['properties'],
			matches: [{ properties: { config: 'true' } }],
		});
		if (!configOnDrive) {
			new Notice('An error occurred fetching Google Drive files.');
			return;
		}

		await Promise.all(
			configOnDrive.map(async ({ properties }) => {
				const path = unSplitPath(properties);
				if (!isSyncIgnored(t, path, true) && canDeleteSyncPath(t, path) && !(await adapter.exists(path))) {
					deletes.push([path, 'delete']);
				}
			}),
		);

		// Local is authoritative: line the path/ID records up with what is
		// really on Google Drive before deleting, creating or updating.
		syncNotice.setMessage('Syncing: matching with Google Drive…');
		const reconciled = await reconcileRemote(t, pathsToIds);
		if (reconciled && (reconciled.trashed || reconciled.staleRemoved || reconciled.adopted)) {
			console.debug('Google Drive push: reconciled with remote', reconciled);
		}

		if (deletes.length) {
			// A path with no Google Drive file is already gone remotely (or was
			// never uploaded): skip it instead of aborting the whole push.
			const idsToDelete = deletes
				.map(([path]) => pathsToIds[path])
				.filter((id): id is string => !!id);
			if (idsToDelete.length < deletes.length) {
				console.debug(
					`Google Drive push: skipped ${deletes.length - idsToDelete.length} deletion(s) with no matching Google Drive file`,
				);
			}

			const uniqueIds = [...new Set(idsToDelete)];
			if (uniqueIds.length) {
				const deleteRequest = await t.drive.batchDelete(uniqueIds);
				if (!deleteRequest) {
					new Notice('An error occurred deleting Google Drive files.');
					return;
				}
			}
			uniqueIds.forEach((id) => delete t.settings.driveIdToPath[id]);
			for (const [path] of deletes) {
				delete pathsToIds[path];
				if (!changedDuringPush.has(path) && t.settings.operations[path] === 'delete') {
					delete t.settings.operations[path];
				}
			}
			await t.saveSettings();
		}

		syncNotice.setMessage('Syncing (33%)');

		const failed = new Map<string, unknown>();
		const skipped: string[] = [];
		const uploaded = new Map<string, { id: string; checksum?: string }>();
		let lastSave = Date.now();
		const saveProgress = async () => {
			if (Date.now() - lastSave < 20_000) return;
			lastSave = Date.now();
			await t.saveSettings();
		};
		const md5Of = async (data: ArrayBuffer) => {
			if (!Platform.isDesktopApp) return;
			try {
				const crypto = await import('crypto');
				return crypto.createHash('md5').update(new Uint8Array(data)).digest('hex');
			} catch {
				return;
			}
		};
		const isLarge = (path: string, size: number) => shouldUseLargeUpload(t, path, size);
		const poolOptions = { maxConcurrency: Platform.isDesktopApp ? undefined : 1 };
		// Creates the file on Google Drive, or overwrites the copy that is
		// already there for this path, so a retried push never duplicates it.
		const uploadOne = async (path: string, note: TFile) => {
			if (changedDuringPush.has(path) || note.path !== path || vault.getFileByPath(path) !== note) {
				changedDuringPush.add(path);
				if (note.path !== path && vault.getFileByPath(note.path) === note) changedDuringPush.add(note.path);
				skipped.push(path);
				return;
			}
			const existingId = pathsToIds[path];
			const parentPath = note.parent?.path;
			const parent = parentPath ? pathsToIds[parentPath] : undefined;
			if (!existingId && parentPath && parentPath !== '/' && !parent) {
				throw new Error('The parent folder is not on Google Drive yet');
			}
			const modifiedTime = new Date().toISOString();
			let id: string | undefined;
			let checksum: string | undefined;
			if (isLarge(path, note.stat.size)) {
				if (existingId) {
					id = await pushLargeFile(t, path, { modifiedTime }, existingId);
				} else {
					const parentId = parent || (await t.drive.getRootFolderId());
					if (!parentId) throw new Error('Could not find the Google Drive parent folder');
					id = await pushLargeFile(t, path, {
						name: note.name,
						parents: [parentId],
						properties: { ...splitPath(path), vault: vault.getName() },
						modifiedTime,
					});
				}
			} else {
				const data = await vault.readBinary(note);
				checksum = await md5Of(data);
				id = existingId
					? await t.drive.updateFile(existingId, new Blob([data]), { modifiedTime })
					: await t.drive.uploadFile(new Blob([data]), note.name, parent, {
							properties: splitPath(path),
							modifiedTime,
						});
			}
			if (!id) throw new Error('Could not upload the file to Google Drive');
			t.settings.driveIdToPath[id] = path;
			pathsToIds[path] = id;
			uploaded.set(path, { id, checksum });
			if (!changedDuringPush.has(path) && !isLarge(path, note.stat.size)) delete t.settings.operations[path];
			await saveProgress();
		};
		const uploadAll = async (
			entries: { path: string; file: TFile }[],
			onDone: () => void,
		) => {
			const failures = await runPool(
				entries,
				({ path, file }) => (isLarge(path, file.stat.size) ? POOL_MAX_BYTES : file.stat.size),
				async ({ path, file }) => {
					await uploadOne(path, file);
					onDone();
				},
				poolOptions,
			);
			for (const { item, error } of failures) {
				failed.set(item.path, error);
				changedDuringPush.add(item.path);
				console.error(`Google Drive push: could not upload ${item.path}`, error);
			}
		};

		if (creates.length) {
			let completed = 0;
			const files = creates.map(([path]) =>
				vault.getAbstractFileByPath(path),
			);

			const folders = files.filter((file) => file instanceof TFolder);

			if (folders.length) {
				const batches = foldersToBatches(folders);

				for (const batch of batches) {
					await batchAsync(
						batch.map((folder) => async () => {
							if (pathsToIds[folder.path]) {
								completed++;
								return;
							}
							const id = await t.drive.createFolder({
								name: folder.name,
								parent: folder.parent
									? pathsToIds[folder.parent.path]
									: undefined,
								properties: splitPath(folder.path),
								modifiedTime: new Date().toISOString(),
							});
							if (!id) {
								new Notice(
									'An error occurred creating Google Drive folders.',
								);
								return;
							}

							completed++;
							syncNotice.setMessage(
								getSyncMessage(33, 66, completed, files.length),
							);

							t.settings.driveIdToPath[id] = folder.path;
							pathsToIds[folder.path] = id;
						}),
					);
				}
			}

			const notes = creates.map(([path]) => ({ path, file: vault.getFileByPath(path) }))
				.filter((entry): entry is { path: string; file: TFile } => entry.file instanceof TFile);
			await uploadAll(notes, () => {
				completed++;
				syncNotice.setMessage(getSyncMessage(33, 66, completed, files.length));
			});
		}

		if (modifies.length) {
			let completed = 0;
			const files = modifies
				.map(([path]) => ({ path, file: vault.getFileByPath(path) }))
				.filter((entry): entry is { path: string; file: TFile } => entry.file instanceof TFile);
			// A modified file with no Google Drive copy is uploaded as new.
			await uploadAll(files, () => {
				completed++;
				syncNotice.setMessage(getSyncMessage(66, 99, completed, files.length));
			});
		}

		// Compare what was just uploaded with what Google Drive stored.
		const toVerify = [...uploaded].filter(([path, upload]) => upload.checksum && !failed.has(path));
		if (toVerify.length) {
			syncNotice.setMessage('Syncing: verifying uploads…');
			// A handful of uploads is cheaper to check one by one than through a
			// listing of the whole vault.
			const listing = toVerify.length > 25 ? await t.drive.searchFiles({ include: ['id', 'md5Checksum'] }) : [];
			const remoteChecksums = new Map((listing ?? []).map((file) => [file.id, file.md5Checksum]));
			for (const [path, upload] of toVerify) {
				let remote = remoteChecksums.get(upload.id);
				if (remote?.toLowerCase() !== upload.checksum) {
					// The listing can lag behind an upload; ask for this file directly.
					try {
						remote = await t.drive.getChecksum(upload.id);
					} catch {
						remote = undefined;
					}
				}
				if (remote?.toLowerCase() === upload.checksum) continue;
				failed.set(path, new Error('Google Drive checksum did not match the local file'));
				changedDuringPush.add(path);
				console.error(`Google Drive push: ${path} did not verify and stays in the queue`);
			}
		}

		const configFilesToSync = (await t.drive.getConfigFilesToSync()).filter((path) => !isSyncIgnored(t, path));

		const foldersToCreate = new Set<string>();
		configFilesToSync.forEach((path) => {
			const parts = path.split('/');
			for (let i = 1; i < parts.length; i++) {
				foldersToCreate.add(parts.slice(0, i).join('/'));
			}
		});

		foldersToCreate.forEach((folder) => {
			if (pathsToIds[folder]) foldersToCreate.delete(folder);
		});

		if (foldersToCreate.size) {
			const batches = foldersToBatches(Array.from(foldersToCreate));

			for (const batch of batches) {
				await batchAsync(
					batch.map((folder) => async () => {
						const id = await t.drive.createFolder({
							name: folder.split('/').pop() || '',
							parent: pathsToIds[
								folder.split('/').slice(0, -1).join('/')
							],
							properties: {
								...splitPath(folder),
								config: 'true',
							},
							modifiedTime: new Date().toISOString(),
						});
						if (!id) {
							new Notice(
								'An error occurred creating Google Drive folders.',
							);
							return;
						}

						t.settings.driveIdToPath[id] = folder;
						pathsToIds[folder] = id;
					}),
				);
			}
		}

		await batchAsync(
			configFilesToSync.map((path) => async () => {
				if (pathsToIds[path]) {
					await t.drive.updateFile(
						pathsToIds[path],
						new Blob([await adapter.readBinary(path)]),
						{ modifiedTime: new Date().toISOString() },
					);
					return;
				}

				const id = await t.drive.uploadFile(
					new Blob([await adapter.readBinary(path)]),
					fileNameFromPath(path),
					pathsToIds[path.split('/').slice(0, -1).join('/')],
					{
						properties: { ...splitPath(path), config: 'true' },
						modifiedTime: new Date().toISOString(),
					},
				);
				if (!id) {
					new Notice(
						'An error occurred creating Google Drive config files.',
					);
					return;
				}

				t.settings.driveIdToPath[id] = path;
				pathsToIds[path] = id;
			}),
		);



		for (const [path] of allOperations) {
			if (!changedDuringPush.has(path)) delete t.settings.operations[path];
		}

		// Keep a readable record of what did not upload, next to the plugin's data.
		await writePushLog(failed.size || skipped.length ? [
			`Push at ${new Date().toISOString()}: ${failed.size} failed, ${skipped.length} skipped`,
			...[...failed].map(([path, error]) => `FAILED  ${path}  |  ${describeError(error)}`),
			...skipped.map((path) => `SKIPPED ${path}  |  changed while the push was running`),
		] : null);

		if (!(await t.endSync(syncNotice, false))) return;

		new Notice(
			failed.size
				? `Sync finished, but ${failed.size} file(s) failed to upload or verify and stay in the queue (see push-errors.log in the plugin folder).`
				: toVerify.length
					? 'Sync complete! All uploads verified.'
					: 'Sync complete!',
		);
	} catch (error) {
		t.lastSyncError = error instanceof Error ? error.message : String(error);
		await writePushLog([`Push at ${new Date().toISOString()} stopped with an error`, describeError(error)]);
		new Notice('Sync failed. Check your connection and try again.');
		console.error('Google Drive push failed', error);
	} finally {
		if (trackingPush) {
			t.pushChangedPaths = undefined;
			for (const path of changedDuringPush) {
				const pending = t.settings.pendingUploads[path];
				const file = vault.getAbstractFileByPath(path);
				const mapped = Object.values(t.settings.driveIdToPath).includes(path);
				if (pending) t.settings.operations[path] = pending.fileId ? 'modify' : 'create';
				else if (file) t.settings.operations[path] = mapped ? 'modify' : 'create';
				else if (mapped) t.settings.operations[path] = 'delete';
				else delete t.settings.operations[path];
			}
			try { await t.saveSettings(); } catch (error) {
				console.error('Could not save pending sync operations', error);
				new Notice('Could not save pending sync operations.');
			}
		}
		if (t.syncing) t.abortSync(syncNotice);
		else syncNotice.hide();
	}
};
