import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const notices = vi.hoisted(() => [] as string[]);

vi.mock('../helpers/large-push', () => ({ shouldUseLargeUpload: () => false, pushLargeFile: vi.fn() }));
vi.mock('../helpers/pull', () => ({ pull: vi.fn(async () => true) }));
vi.mock('../helpers/sync-ignore', () => ({
	loadSyncIgnore: vi.fn(async () => {}),
	isSyncIgnored: () => false,
	canDeleteSyncPath: () => true,
}));
vi.mock('obsidian', () => {
	class TFile {
		stat = { size: 4 };
		path = '';
		name = '';
		parent?: { path: string };
	}
	class TFolder {
		path = '';
		name = '';
		parent?: { path: string };
	}
	return {
		Modal: class {},
		Notice: class {
			constructor(message: string) {
				notices.push(message);
			}
		},
		Setting: class {},
		TFile,
		TFolder,
		setIcon: vi.fn(),
		requestUrl: vi.fn(),
		TAbstractFile: class {},
		Platform: { isDesktopApp: true },
		FileSystemAdapter: class {},
	};
});

import { TFile, TFolder } from 'obsidian';
import { folderMimeType, splitPath } from '../helpers/drive';
import { push } from '../helpers/push';

const bytes = (text: string) => new TextEncoder().encode(text).buffer;
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

interface RemoteFile {
	id: string;
	path: string;
	folder?: boolean;
	md5Checksum?: string;
}

const setup = (options: {
	local: Record<string, string | null>;
	operations: Record<string, 'create' | 'modify' | 'delete'>;
	driveIdToPath: Record<string, string>;
	remote: RemoteFile[];
	storedChecksum?: (path: string, content: string) => string;
}) => {
	const root = { path: '/' };
	const files = new Map<string, TFile | TFolder>();
	const contents = new Map<string, string>();
	for (const [path, content] of Object.entries(options.local)) {
		const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
		const parent = parentPath ? (files.get(parentPath) as TFolder) : root;
		const entry = content === null ? new TFolder() : new TFile();
		Object.assign(entry, { path, name: path.split('/').at(-1), parent });
		files.set(path, entry);
		if (content !== null) contents.set(path, content);
	}
	const remote = [...options.remote];
	let nextId = 1;
	const store = (id: string, path: string, content: string) => {
		const checksum = options.storedChecksum?.(path, content) ?? md5(content);
		const existing = remote.find((file) => file.id === id);
		if (existing) existing.md5Checksum = checksum;
		else remote.push({ id, path, md5Checksum: checksum });
	};
	const blobText = async (blob: Blob) => new TextDecoder().decode(await blob.arrayBuffer());
	const drive = {
		searchFiles: vi.fn(async (data: { matches?: unknown[] }) => {
			if (data.matches) return [];
			return remote.map((file) => ({
				id: file.id,
				properties: splitPath(file.path),
				mimeType: file.folder ? folderMimeType : 'text/markdown',
				md5Checksum: file.md5Checksum,
			}));
		}),
		batchDelete: vi.fn(async () => true),
		getRootFolderId: vi.fn(async () => 'root-id'),
		createFolder: vi.fn(async () => `new-folder-${nextId++}`),
		uploadFile: vi.fn(async (blob: Blob, name: string, _parent: unknown, metadata: { properties: Record<string, string> }) => {
			const id = `new-${nextId++}`;
			store(id, Object.values(metadata.properties).join(''), await blobText(blob));
			return id;
		}),
		updateFile: vi.fn(async (id: string, blob: Blob) => {
			store(id, '', await blobText(blob));
			return id;
		}),
		updateFileMetadata: vi.fn(async (id: string) => id),
		getChecksum: vi.fn(async (id: string) => remote.find((file) => file.id === id)?.md5Checksum),
		getConfigFilesToSync: vi.fn(async () => []),
	};
	const syncNotice = { setMessage: vi.fn(), hide: vi.fn() };
	const plugin = {
		syncing: false,
		pushChangedPaths: undefined as Set<string> | undefined,
		app: {
			vault: {
				configDir: '.config',
				getName: () => 'vault',
				adapter: { exists: vi.fn(async () => true) },
				getFolderByPath: (path: string) => (files.get(path) instanceof TFolder ? files.get(path) : null),
				getAbstractFileByPath: (path: string) => files.get(path),
				getFileByPath: (path: string) => (files.get(path) instanceof TFile ? files.get(path) : undefined),
				readBinary: vi.fn(async (file: TFile) => bytes(contents.get(file.path) ?? '')),
			},
		},
		settings: {
			pendingUploads: {},
			operations: { ...options.operations } as Record<string, string>,
			driveIdToPath: { ...options.driveIdToPath } as Record<string, string>,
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
	return { plugin, drive, syncNotice };
};

describe('push treats the local vault as authoritative', () => {
	beforeEach(() => {
		notices.length = 0;
		vi.spyOn(console, 'debug').mockImplementation(() => {});
		vi.spyOn(console, 'error').mockImplementation(() => {});
	});

	it('skips a deletion with no Google Drive file instead of aborting', async () => {
		const { plugin, drive } = setup({
			local: { 'kept.md': 'kept' },
			operations: { 'never-uploaded.md': 'delete', 'old.md': 'delete', 'kept.md': 'modify' },
			driveIdToPath: { 'old-id': 'old.md', 'kept-id': 'kept.md' },
			remote: [{ id: 'old-id', path: 'old.md' }, { id: 'kept-id', path: 'kept.md' }],
		});

		await push(plugin as never, true);

		expect(drive.batchDelete).toHaveBeenCalledWith(['old-id']);
		expect(drive.updateFile).toHaveBeenCalledWith('kept-id', expect.any(Blob), expect.any(Object));
		expect(plugin.settings.operations).toEqual({});
		expect(plugin.settings.driveIdToPath).toEqual({ 'kept-id': 'kept.md' });
		expect(plugin.endSync).toHaveBeenCalled();
		expect(notices).toContain('Sync complete! All uploads verified.');
	});

	it('uploads a modified file as new when it has no Google Drive copy', async () => {
		const { plugin, drive } = setup({
			local: { 'note.md': 'text' },
			operations: { 'note.md': 'modify' },
			driveIdToPath: {},
			remote: [],
		});

		await push(plugin as never, true);

		expect(drive.updateFile).not.toHaveBeenCalled();
		expect(drive.uploadFile).toHaveBeenCalledTimes(1);
		expect(Object.values(plugin.settings.driveIdToPath)).toEqual(['note.md']);
		expect(plugin.settings.operations).toEqual({});
	});

	it('overwrites the copy already on Google Drive instead of creating a duplicate', async () => {
		const { plugin, drive } = setup({
			local: { folder: null, 'folder/note.md': 'local text' },
			operations: { folder: 'create', 'folder/note.md': 'create' },
			driveIdToPath: {},
			remote: [
				{ id: 'folder-id', path: 'folder', folder: true },
				{ id: 'note-id', path: 'folder/note.md', md5Checksum: 'outdated' },
				{ id: 'note-copy', path: 'folder/note.md', md5Checksum: 'outdated' },
			],
		});

		await push(plugin as never, true);

		expect(drive.createFolder).not.toHaveBeenCalled();
		expect(drive.uploadFile).not.toHaveBeenCalled();
		expect(drive.updateFile).toHaveBeenCalledWith('note-id', expect.any(Blob), expect.any(Object));
		expect(drive.updateFileMetadata).toHaveBeenCalledWith('note-copy', { trashed: true });
		expect(plugin.settings.driveIdToPath).toEqual({ 'folder-id': 'folder', 'note-id': 'folder/note.md' });
		expect(plugin.settings.operations).toEqual({});
	});

	it('drops the record of a file that is gone remotely and uploads it again', async () => {
		const { plugin, drive } = setup({
			local: { 'note.md': 'text' },
			operations: { 'note.md': 'modify' },
			driveIdToPath: { 'vanished-id': 'note.md' },
			remote: [],
		});

		await push(plugin as never, true);

		expect(drive.updateFile).not.toHaveBeenCalled();
		expect(drive.uploadFile).toHaveBeenCalledTimes(1);
		expect(plugin.settings.driveIdToPath['vanished-id']).toBeUndefined();
		expect(plugin.settings.operations).toEqual({});
	});

	it('keeps a file queued when Google Drive stored different bytes', async () => {
		const { plugin, drive } = setup({
			local: { 'good.md': 'good', 'bad.md': 'bad' },
			operations: { 'good.md': 'create', 'bad.md': 'create' },
			driveIdToPath: {},
			remote: [],
			storedChecksum: (path, content) => (content === 'bad' ? 'corrupted' : md5(content)),
		});

		await push(plugin as never, true);

		expect(drive.uploadFile).toHaveBeenCalledTimes(2);
		// Two uploads are checked one by one, with no listing of the whole vault.
		expect(drive.getChecksum).toHaveBeenCalledTimes(2);
		expect(plugin.settings.operations).toEqual({ 'bad.md': 'modify' });
		expect(plugin.endSync).toHaveBeenCalled();
		expect(notices.some((notice) => notice.includes('1 file(s) failed'))).toBe(true);
	});

	it('keeps going after one upload fails', async () => {
		const { plugin, drive } = setup({
			local: { 'a.md': 'a', 'b.md': 'b', 'c.md': 'c' },
			operations: { 'a.md': 'create', 'b.md': 'create', 'c.md': 'create' },
			driveIdToPath: {},
			remote: [],
		});
		const upload = drive.uploadFile.getMockImplementation()!;
		drive.uploadFile.mockImplementation(async (blob, name, parent, metadata) => {
			if (name === 'b.md') throw new Error('network');
			return upload(blob, name, parent, metadata);
		});

		await push(plugin as never, true);

		expect(drive.uploadFile).toHaveBeenCalledTimes(3);
		expect(plugin.settings.operations).toEqual({ 'b.md': 'create' });
		expect(Object.values(plugin.settings.driveIdToPath).sort()).toEqual(['a.md', 'c.md']);
		expect(plugin.endSync).toHaveBeenCalled();
	});
});
