import { describe, expect, it, vi } from 'vitest';

const largeUpload = vi.hoisted(() => vi.fn());
const modalText = vi.hoisted(() => [] as string[]);
vi.mock('../helpers/large-push', () => ({ shouldUseLargeUpload: () => false, pushLargeFile: largeUpload }));

vi.mock('obsidian', () => {
	class Element {
		createEl() {
			return new Element();
		}
		createDiv() {
			return new Element();
		}
		createSpan() {
			return new Element();
		}
		setText(text: string) { modalText.push(text); }
		addClass() {}
		empty() {}
		append() {}
	}
	class Modal {
		app: unknown;
		contentEl = new Element();
		constructor(app: unknown) {
			this.app = app;
		}
		setTitle() {}
		open() {
			const confirm = [...buttons].reverse().find((button) => button.text === 'Confirm');
			void confirm?.click?.();
		}
		close() {
			(this as { onClose?: () => void }).onClose?.();
		}
	}
	const buttons: { text?: string; click?: () => void | Promise<void> }[] = [];
	class Setting {
		constructor(_element: unknown) {}
		addButton(configure: (button: unknown) => void) {
			const state: { text?: string; click?: () => void | Promise<void> } = {};
			const button = {
				setButtonText(text: string) {
					state.text = text;
					return button;
				},
				setCta: () => button,
				setDisabled: () => button,
				onClick(click: () => void | Promise<void>) {
					state.click = click;
					return button;
				},
			};
			configure(button);
			buttons.push(state);
			return this;
		}
	}
	class TFile {
		stat = { size: 1 };
		path: string;
		name: string;
		parent?: { path: string };
		constructor(path = '', parent?: { path: string }) {
			this.path = path;
			this.name = path.split('/').at(-1) ?? path;
			this.parent = parent;
		}
	}
	class TFolder {
		path = '';
		name = '';
		parent?: { path: string };
	}
	return {
		Modal,
		Notice: class {},
		Setting,
		TFile,
		TFolder,
		setIcon: vi.fn(),
		requestUrl: vi.fn(),
		TAbstractFile: class {},
		Platform: { isDesktopApp: false },
		FileSystemAdapter: class {},
	};
});

import { TFile, TFolder, setIcon } from 'obsidian';
import { ConfirmPushModal, ConfirmUndoModal, push } from '../helpers/push';

describe('push', () => {
	it('does nothing while another sync is running', async () => {
		const plugin = { syncing: true, startSync: vi.fn() };

		await push(plugin as never);

		expect(plugin.startSync).not.toHaveBeenCalled();
	});

	it.each([['', 'none'], ['*.mp4', 'none'], ['', 'modify'], ['', 'delete'], ['', 'failure'], ['', 'rename'], ['', 'prior-rename'], ['', 'prior-modify-rename'], ['', 'resume'], ['', 'resume-no-op'], ['', 'resume-failure'], ['', 'resume-change']])('pushes with rules %s and event %s', async (rules, scenario) => {
		const root = { path: '' };
		const folder = new TFolder();
		const created = new TFile();
		const modified = new TFile();
		Object.assign(folder, { path: 'folder', name: 'folder', parent: root });
		Object.assign(created, {
			path: 'folder/new.md',
			name: 'new.md',
			parent: folder,
		});
		Object.assign(modified, {
			path: 'changed.md',
			name: 'changed.md',
			parent: root,
		});
		const files = new Map<string, TFile | TFolder>([
			[folder.path, folder],
			[created.path, created],
			[modified.path, modified],
		]);
		const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
		const drive = {
			searchFiles: vi
				.fn()
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce([]),
			getChanges: vi.fn(async () => []),
			batchDelete: vi.fn(async () => true),
			getRootFolderId: vi.fn(async () => 'root-id'),
			createFolder: vi.fn(async () => 'folder-id'),
			uploadFile: vi.fn(async () => 'created-id'),
			updateFile: vi.fn(async () => 'updated-id'),
			getConfigFilesToSync: vi.fn(async () => []),
		};
		const plugin = {
			syncing: false,
			pushChangedPaths: undefined as Set<string> | undefined,
			app: {
				vault: {
					configDir: '.config',
					adapter: { exists: vi.fn(async () => true), read: vi.fn(async () => rules) },
					getAllLoadedFiles: vi.fn(() => [...files.values()]),
					getFolderByPath: vi.fn((path: string) => { const f = files.get(path); return f instanceof TFolder ? f : null; }),
					getAbstractFileByPath: vi.fn((path: string) => files.get(path)),
					getFileByPath: vi.fn((path: string) => files.get(path)),
					readBinary: vi.fn(async () => new ArrayBuffer(1)),
				},
			},
			accessToken: { token: 'access', expiresAt: Date.now() + 3_600_000 },
			settings: {
				pendingUploads: {},
				operations: {
					'deleted.md': 'delete',
					folder: 'create',
					'folder/new.md': 'create',
					'changed.md': 'modify',
				},
				driveIdToPath: {
					'deleted-id': 'deleted.md',
					'changed-id': 'changed.md',
					'data-id': '.config/plugins/google-drive-sync/data.json',
				},
				lastSyncedAt: 0,
				changesToken: 'changes',
			},
			drive,
			startSync: vi.fn(async () => syncNotice),
			endSync: vi.fn(async () => {
				plugin.syncing = false;
				return true;
			}),
			abortSync: vi.fn(),
			saveSettings: vi.fn(async () => {}),
		};

		if (rules) {
			Object.assign(plugin.settings.operations, { 'old.mp4': 'delete', 'new.mp4': 'create', 'changed.mp4': 'modify', 'remote': 'delete' });
			Object.assign(plugin.settings.driveIdToPath, { movie: 'old.mp4', child: 'remote/keep.mp4', parent: 'remote' });
		}

		const later = new TFile();
		Object.assign(later, { path: 'folder/later.md', name: 'later.md', parent: folder });
		if (scenario === 'prior-rename') {
			files.set(later.path, later);
			(plugin.settings.operations as Record<string, string>)[later.path] = 'create';
		}
		if (scenario === "prior-modify-rename") {
			files.set(later.path, later);
			Object.assign(plugin.settings.operations, { [later.path]: "modify" });
			Object.assign(plugin.settings.driveIdToPath, { "later-id": later.path, "collision-id": "folder/renamed-later.md" });
			drive.updateFile.mockImplementation(async () => {
				const oldPath = later.path;
				files.delete(oldPath);
				plugin.pushChangedPaths?.add(oldPath);
				(plugin.settings.operations as Record<string, string>)[oldPath] = "delete";
				later.path = "folder/renamed-later.md";
				files.set(later.path, later);
				plugin.pushChangedPaths?.add(later.path);
				(plugin.settings.operations as Record<string, string>)[later.path] = "create";
				return "updated-id";
			});
		}
		largeUpload.mockReset();
		modalText.length = 0;
		if (scenario === 'resume-no-op') delete (plugin.settings.operations as Record<string, string>)[created.path];
		if (scenario.startsWith('resume')) {
			Object.assign(plugin.settings.pendingUploads, { [created.path]: { url: 'https://www.googleapis.com/session', size: 1, checksum: 'x' } });
			largeUpload.mockImplementation(async () => {
				expect(plugin.pushChangedPaths).toBeInstanceOf(Set);
				if (scenario === 'resume-failure') throw new Error('resume failed');
				(plugin.settings.driveIdToPath as Record<string, string>)['created-id'] = created.path;
				(plugin.settings.operations as Record<string, string>)[created.path] = 'modify';
				delete (plugin.settings.pendingUploads as Record<string, unknown>)[created.path];
				if (scenario === 'resume-change') plugin.pushChangedPaths?.add(created.path);
				return 'created-id';
			});
		}
		drive.uploadFile.mockImplementation(async () => {
			if (['modify', 'delete', 'failure'].includes(scenario)) {
				plugin.pushChangedPaths?.add(created.path);
				if (scenario === 'delete') {
					files.delete(created.path);
					delete (plugin.settings.operations as Record<string, string>)[created.path];
				}
			}
			if (scenario === 'prior-rename' && later.path === 'folder/later.md') {
				files.delete(later.path);
				plugin.pushChangedPaths?.add(later.path);
				delete (plugin.settings.operations as Record<string, string>)[later.path];
				later.path = 'folder/renamed-later.md';
				later.name = 'renamed-later.md';
				files.set(later.path, later);
				plugin.pushChangedPaths?.add(later.path);
				(plugin.settings.operations as Record<string, string>)[later.path] = 'create';
			}
			if (scenario === 'rename') {
				const oldPath = created.path;
				files.delete(oldPath);
				created.path = 'folder/renamed.md';
				created.name = 'renamed.md';
				files.set(created.path, created);
				plugin.pushChangedPaths?.add(oldPath);
				plugin.pushChangedPaths?.add(created.path);
				delete (plugin.settings.operations as Record<string, string>)[oldPath];
				(plugin.settings.operations as Record<string, string>)[created.path] = 'create';
			}
			if (scenario === 'failure') throw new Error('upload failed');
			return 'created-id';
		});

		await push(plugin as never);


		if (scenario === "prior-modify-rename") {
			expect(drive.updateFile).toHaveBeenCalledTimes(1);
			expect((plugin.settings.operations as Record<string, string>)["folder/later.md"]).toBe("delete");
			expect((plugin.settings.operations as Record<string, string>)["folder/renamed-later.md"]).toBeDefined();
			expect(plugin.endSync).toHaveBeenCalledWith(syncNotice, false);
			return;
		}
		if (scenario.startsWith('resume')) {
			expect(largeUpload).toHaveBeenCalledWith(plugin, created.path, {}, undefined);
			expect(plugin.pushChangedPaths).toBeUndefined();
			if (scenario === 'resume-no-op') expect(modalText).toContain(`: ${created.path}`);
			if (scenario === 'resume-failure' || scenario === 'resume-change') {
				expect(drive.getChanges).not.toHaveBeenCalled();
				expect((plugin.settings.operations as Record<string, string>)[created.path]).toBe(scenario === 'resume-failure' ? 'create' : 'modify');
				expect(plugin.endSync).not.toHaveBeenCalled();
			} else {
				expect(drive.getChanges).toHaveBeenCalled();
				expect(largeUpload.mock.invocationCallOrder[0]!).toBeLessThan(drive.getChanges.mock.invocationCallOrder[0]!);
				expect(drive.uploadFile).not.toHaveBeenCalled();
				expect(drive.updateFile).toHaveBeenCalledTimes(2);
				expect(plugin.settings.operations).toEqual({});
			}
			return;
		}
		expect(drive.uploadFile).toHaveBeenCalledTimes(1);
		if (scenario === 'prior-rename') {
			expect(drive.uploadFile).toHaveBeenCalledTimes(1);
			expect(plugin.settings.operations).toEqual({ 'folder/renamed-later.md': 'create' });
			return;
		}
		if (scenario === 'rename') {
			expect((plugin.settings.driveIdToPath as Record<string, string>)['created-id']).toBe('folder/new.md');
			expect(plugin.settings.operations).toEqual({ 'folder/new.md': 'delete', 'folder/renamed.md': 'create' });
			return;
		}
		if (scenario === 'failure') {
			// One failed file stays queued; the rest of the push still completes.
			expect((plugin.settings.operations as Record<string, string>)[created.path]).toBe('create');
			expect(drive.updateFile).toHaveBeenCalledTimes(1);
			expect(plugin.settings.operations).toEqual({ [created.path]: 'create' });
			expect(plugin.endSync).toHaveBeenCalledWith(syncNotice, false);
			return;
		}

		expect(drive.updateFile).toHaveBeenCalledTimes(1);
		expect(drive.batchDelete).toHaveBeenCalledWith(['deleted-id']);
		expect(drive.getRootFolderId).toHaveBeenCalledWith(true);
		expect(drive.createFolder).toHaveBeenCalled();
		expect(drive.uploadFile).toHaveBeenCalled();
		expect(drive.updateFile).toHaveBeenCalledWith(
			'changed-id',
			expect.any(Blob),
			expect.any(Object),
		);
		expect(plugin.settings.operations).toEqual(scenario === 'none' ? {} : { [created.path]: scenario });
		expect(plugin.endSync).toHaveBeenCalledWith(syncNotice, false);
	});
});


describe('ConfirmPushModal', () => {
	it('does not offer undo for a pending path or its parent', () => {
		vi.mocked(setIcon).mockClear();
		const plugin = { app: {}, settings: { pendingUploads: { 'folder/file.bin': {} } } };
		new ConfirmPushModal(plugin as never, [['folder', 'create'], ['folder/file.bin', 'create'], ['other', 'create']], vi.fn());
		expect(setIcon).toHaveBeenCalledTimes(1);
	});
});

describe('ConfirmUndoModal', () => {
	it('undoes a local create by trashing the created file', async () => {
		const file = { path: 'note.md' };
		const modal = Object.create(
			ConfirmUndoModal.prototype,
		) as ConfirmUndoModal;
		Object.assign(modal, {
			app: { vault: { getAbstractFileByPath: vi.fn(() => file) } },
			t: { deleteFile: vi.fn(async () => undefined) },
		});

		await modal.handleCreate('note.md');

		expect(modal.t.deleteFile).toHaveBeenCalledWith(file);
	});
});
