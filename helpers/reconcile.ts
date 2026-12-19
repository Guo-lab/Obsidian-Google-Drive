import type ObsidianGoogleDrive from '../main';
import { folderMimeType, unSplitPath } from './drive';

/** Duplicates above this count are left alone: something else is wrong. */
export const MAX_DUPLICATES_TO_TRASH = 500;

export interface ReconcileResult {
	/** Remote files that share a path with the copy that was kept. */
	trashed: number;
	/** Local ID records that no longer exist on Google Drive. */
	staleRemoved: number;
	/** Remote files found by path that had no local ID record. */
	adopted: number;
}

/**
 * Makes the local path/ID records match what is on Google Drive, treating the
 * local vault as authoritative: a path that already exists remotely is reused
 * instead of uploaded again, records of files that are gone are dropped, and
 * extra remote copies of the same path are moved to the Drive trash.
 * Returns undefined when the remote listing could not be read; the push then
 * continues with the records it has.
 */
export async function reconcileRemote(
	t: ObsidianGoogleDrive,
	pathsToIds: Record<string, string>,
): Promise<ReconcileResult | undefined> {
	const remote = await t.drive.searchFiles({ include: ['id', 'properties', 'mimeType'] });
	if (!remote) return;

	const byPath = new Map<string, { id: string; folder: boolean }[]>();
	const remoteIds = new Set<string>();
	for (const file of remote) {
		if (!file.id || !file.properties) continue;
		const path = unSplitPath(file.properties);
		if (!path) continue;
		remoteIds.add(file.id);
		const entries = byPath.get(path) ?? [];
		entries.push({ id: file.id, folder: file.mimeType === folderMimeType });
		byPath.set(path, entries);
	}

	const result: ReconcileResult = { trashed: 0, staleRemoved: 0, adopted: 0 };

	for (const [id, path] of Object.entries(t.settings.driveIdToPath)) {
		if (remoteIds.has(id)) continue;
		delete t.settings.driveIdToPath[id];
		if (pathsToIds[path] === id) delete pathsToIds[path];
		result.staleRemoved++;
	}

	const duplicates: string[] = [];
	for (const [path, entries] of byPath) {
		const known = pathsToIds[path];
		const keep = entries.find((entry) => entry.id === known) ?? entries[0]!;
		if (known !== keep.id) {
			pathsToIds[path] = keep.id;
			result.adopted++;
		}
		t.settings.driveIdToPath[keep.id] = path;
		for (const entry of entries) {
			if (entry.id === keep.id) continue;
			delete t.settings.driveIdToPath[entry.id];
			// A duplicate folder may hold files; only duplicate files are trashed.
			if (!entry.folder) duplicates.push(entry.id);
		}
	}

	if (duplicates.length && duplicates.length <= MAX_DUPLICATES_TO_TRASH) {
		for (const id of duplicates) {
			if (await t.drive.updateFileMetadata(id, { trashed: true })) result.trashed++;
		}
	} else if (duplicates.length) {
		console.warn(`Google Drive push: ${duplicates.length} duplicate files found; left untouched`);
	}

	return result;
}
