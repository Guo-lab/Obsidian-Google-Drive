import { pushLargeFile, shouldUseLargeUpload } from './large-push';
import { loadSyncIgnore, isSyncIgnored, canDeleteSyncPath } from './sync-ignore';
import type ObsidianGoogleDrive from '../main';
import { Modal, Notice, setIcon, Setting, TFile, TFolder } from 'obsidian';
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

		if (deletes.length) {
			const idsToDelete = deletes.map(([path]) => {
				const id = pathsToIds[path];
				return id;
			});
			if (idsToDelete.some((id) => !id)) {
				new Notice(
					'Could not identify all Google Drive files to delete.',
				);
				return;
			}

			const uniqueIds = [...new Set(idsToDelete as string[])];
			const deleteRequest = await t.drive.batchDelete(uniqueIds);
			if (!deleteRequest) {
				new Notice('An error occurred deleting Google Drive files.');
				return;
			}
			uniqueIds.forEach((id) => delete t.settings.driveIdToPath[id]);
		}

		syncNotice.setMessage('Syncing (33%)');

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
			for (const { path, file: note } of notes) {
				if (changedDuringPush.has(path) || note.path !== path || vault.getFileByPath(path) !== note) {
					changedDuringPush.add(path);
					if (note.path !== path && vault.getFileByPath(note.path) === note) changedDuringPush.add(note.path);
					continue;
				}
				const name = note.name;
			  const parent = note.parent ? pathsToIds[note.parent.path] : undefined;
			  const modifiedTime = new Date().toISOString();
			  let id: string | undefined;
			  if (shouldUseLargeUpload(t, path, note.stat.size)) {
			    const parentId = parent || await t.drive.getRootFolderId();
			    if (!parentId) throw new Error('Could not find the Google Drive parent folder');
			    id = await pushLargeFile(t, path, {
			      name: name,
			      parents: [parentId],
			      properties: { ...splitPath(path), vault: vault.getName() },
			      modifiedTime,
			    });
			  } else {
			    id = await t.drive.uploadFile(new Blob([await vault.readBinary(note)]), name, parent, {
			      properties: splitPath(path), modifiedTime,
			    });
			  }
			  if (!id) throw new Error('Could not create Google Drive file');
			  t.settings.driveIdToPath[id] = path;
			  if (t.settings.operations[path] === 'create') t.settings.operations[path] = 'modify';
			  await t.saveSettings();
			  completed++;
			  syncNotice.setMessage(getSyncMessage(33, 66, completed, files.length));
			}
		}

		if (modifies.length) {
		  let completed = 0;
		  const files = modifies.map(([path]) => ({ path, file: vault.getFileByPath(path) }))
			.filter((entry): entry is { path: string; file: TFile } => entry.file instanceof TFile);
		  const pathToId = Object.fromEntries(Object.entries(t.settings.driveIdToPath).map(([id, path]) => [path, id]));
		  for (const { path, file } of files) {
			if (changedDuringPush.has(path) || file.path !== path || vault.getFileByPath(path) !== file) {
				changedDuringPush.add(path);
				if (file.path !== path && vault.getFileByPath(file.path) === file) changedDuringPush.add(file.path);
				continue;
			}
		    const targetId = pathToId[path];
		    if (!targetId) throw new Error('Could not find the Google Drive file to update');
		    const metadata = { modifiedTime: new Date().toISOString() };
		    const id = shouldUseLargeUpload(t, path, file.stat.size)
		      ? await pushLargeFile(t, path, metadata, targetId)
		      : await t.drive.updateFile(targetId, new Blob([await vault.readBinary(file)]), metadata);
		    if (!id) throw new Error('Could not update Google Drive file');
		    completed++;
		    syncNotice.setMessage(getSyncMessage(66, 99, completed, files.length));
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

		if (!(await t.endSync(syncNotice, false))) return;

		new Notice('Sync complete!');
	} catch (error) {
		t.lastSyncError = error instanceof Error ? error.message : String(error);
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
