import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({ requestUrl: vi.fn(), TAbstractFile: class {}, TFolder: class {} }));

import { reconcileRemote } from '../helpers/reconcile';
import { folderMimeType, splitPath } from '../helpers/drive';

const remoteFile = (id: string, path: string, folder = false) => ({
	id,
	properties: splitPath(path),
	mimeType: folder ? folderMimeType : 'text/markdown',
});

const makePlugin = (remote: unknown[] | undefined, driveIdToPath: Record<string, string>) => {
	const drive = {
		searchFiles: vi.fn(async () => remote),
		updateFileMetadata: vi.fn(async (id: string) => id),
	};
	return { drive, settings: { driveIdToPath } };
};

const invert = (map: Record<string, string>) =>
	Object.fromEntries(Object.entries(map).map(([id, path]) => [path, id]));

describe('reconcileRemote', () => {
	it('drops records of files that are gone and adopts remote files found by path', async () => {
		const plugin = makePlugin(
			[remoteFile('kept', 'a.md'), remoteFile('found', 'b.md')],
			{ kept: 'a.md', stale: 'gone.md' },
		);
		const pathsToIds = invert(plugin.settings.driveIdToPath);

		const result = await reconcileRemote(plugin as never, pathsToIds);

		expect(result).toEqual({ trashed: 0, staleRemoved: 1, adopted: 1 });
		expect(plugin.settings.driveIdToPath).toEqual({ kept: 'a.md', found: 'b.md' });
		expect(pathsToIds).toEqual({ 'a.md': 'kept', 'b.md': 'found' });
		expect(plugin.drive.updateFileMetadata).not.toHaveBeenCalled();
	});

	it('keeps the recorded copy and trashes other files with the same path', async () => {
		const plugin = makePlugin(
			[remoteFile('dup-1', 'a.md'), remoteFile('mine', 'a.md'), remoteFile('dup-2', 'a.md')],
			{ mine: 'a.md' },
		);
		const pathsToIds = invert(plugin.settings.driveIdToPath);

		const result = await reconcileRemote(plugin as never, pathsToIds);

		expect(result?.trashed).toBe(2);
		expect(pathsToIds['a.md']).toBe('mine');
		expect(plugin.drive.updateFileMetadata.mock.calls.map(([id]) => id).sort()).toEqual(['dup-1', 'dup-2']);
		expect(plugin.drive.updateFileMetadata).toHaveBeenCalledWith('dup-1', { trashed: true });
		expect(plugin.settings.driveIdToPath).toEqual({ mine: 'a.md' });
	});

	it('never trashes a duplicate folder', async () => {
		const plugin = makePlugin(
			[remoteFile('f1', 'folder', true), remoteFile('f2', 'folder', true)],
			{ f1: 'folder' },
		);
		const pathsToIds = invert(plugin.settings.driveIdToPath);

		const result = await reconcileRemote(plugin as never, pathsToIds);

		expect(result?.trashed).toBe(0);
		expect(plugin.drive.updateFileMetadata).not.toHaveBeenCalled();
		expect(pathsToIds.folder).toBe('f1');
	});

	it('leaves everything alone when there are implausibly many duplicates', async () => {
		const remote = [remoteFile('keep', 'a.md')];
		for (let i = 0; i < 501; i++) remote.push(remoteFile(`dup-${i}`, 'a.md'));
		const plugin = makePlugin(remote, { keep: 'a.md' });
		vi.spyOn(console, 'warn').mockImplementation(() => {});

		const result = await reconcileRemote(plugin as never, { 'a.md': 'keep' });

		expect(result?.trashed).toBe(0);
		expect(plugin.drive.updateFileMetadata).not.toHaveBeenCalled();
	});

	it('changes nothing when the remote listing cannot be read', async () => {
		const plugin = makePlugin(undefined, { stale: 'gone.md' });
		const pathsToIds = invert(plugin.settings.driveIdToPath);

		expect(await reconcileRemote(plugin as never, pathsToIds)).toBeUndefined();
		expect(plugin.settings.driveIdToPath).toEqual({ stale: 'gone.md' });
		expect(pathsToIds).toEqual({ 'gone.md': 'stale' });
	});
});
