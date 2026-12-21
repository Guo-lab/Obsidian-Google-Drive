import { FileSystemAdapter, Notice, Platform } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import { openDesktopSource } from './desktop-source';
import { folderMimeType, unSplitPath } from './drive';
import { isSyncIgnored, loadSyncIgnore } from './sync-ignore';

export interface RemoteEntry {
	id: string;
	md5Checksum?: string;
	mimeType?: string;
	properties?: Record<string, string>;
}

export interface VerifyPlan {
	/** Local files that have a Google Drive copy to compare with. */
	toHash: { path: string; id: string; remoteMd5?: string }[];
	/** Local files with no Google Drive copy. */
	missing: string[];
	/** Local files already waiting in the push queue; the next push handles them. */
	alreadyQueued: string[];
	/** Google Drive files whose path has no local file. Reported only. */
	remoteOnly: string[];
}

/**
 * Pairs every local file with its Google Drive copy: by the recorded file ID
 * when that ID is still on Drive, otherwise by the path stored on the remote file.
 */
export function planVerification(
	localPaths: string[],
	driveIdToPath: Record<string, string>,
	remote: RemoteEntry[],
	operations: Record<string, string>,
): VerifyPlan {
	const remoteById = new Map<string, RemoteEntry>();
	const remoteByPath = new Map<string, RemoteEntry>();
	for (const file of remote) {
		if (!file.id || file.mimeType === folderMimeType || file.properties?.config === 'true') continue;
		remoteById.set(file.id, file);
		const path = file.properties ? unSplitPath(file.properties) : '';
		if (path && !remoteByPath.has(path)) remoteByPath.set(path, file);
	}
	const idByPath = new Map<string, string>();
	for (const [id, path] of Object.entries(driveIdToPath)) {
		if (remoteById.has(id)) idByPath.set(path, id);
	}

	const plan: VerifyPlan = { toHash: [], missing: [], alreadyQueued: [], remoteOnly: [] };
	const local = new Set(localPaths);
	for (const path of localPaths) {
		if (operations[path]) {
			plan.alreadyQueued.push(path);
			continue;
		}
		const entry = remoteById.get(idByPath.get(path) ?? '') ?? remoteByPath.get(path);
		if (!entry) plan.missing.push(path);
		else plan.toHash.push({ path, id: entry.id, remoteMd5: entry.md5Checksum });
	}
	for (const [path] of remoteByPath) {
		if (!local.has(path)) plan.remoteOnly.push(path);
	}
	return plan;
}

/**
 * Compares the MD5 of every local file with the MD5 Google Drive stores for its
 * copy, without downloading anything. Files that differ or are missing are put
 * back in the push queue; nothing is changed on Google Drive or in the vault.
 */
export const verifyAll = async (t: ObsidianGoogleDrive) => {
	if (t.syncing) return;
	const adapter = t.app.vault.adapter;
	if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
		new Notice('Verifying against Google Drive needs the desktop app.');
		return;
	}
	const notice = await t.startSync();
	const reportPath = t.manifest?.dir ? `${t.manifest.dir}/verify-report.log` : undefined;
	try {
		if (reportPath) await adapter.write(reportPath, `Verification started at ${new Date().toISOString()} and has not finished\n`);
		await loadSyncIgnore(t);
		notice.setMessage('Verifying: listing Google Drive files…');
		const remote = await t.drive.searchFiles({ include: ['id', 'md5Checksum', 'mimeType', 'properties'] });
		if (!remote) {
			new Notice('Could not list Google Drive files. Nothing was verified.');
			if (reportPath) await adapter.write(reportPath, `Verification at ${new Date().toISOString()}: could not list Google Drive files\n`);
			return;
		}
		const files = t.app.vault.getFiles().filter((file) => !isSyncIgnored(t, file.path, false));
		const sizes = new Map(files.map((file) => [file.path, file.stat.size]));
		const plan = planVerification(
			files.map((file) => file.path),
			t.settings.driveIdToPath,
			remote,
			t.settings.operations,
		);
		const remoteOnly = plan.remoteOnly.filter((path) => !isSyncIgnored(t, path, false));

		// Local MD5s from earlier runs are reused while a file's size and
		// modification time are unchanged, so only new or edited files are read.
		const dir = t.manifest?.dir;
		const cachePath = dir ? `${dir}/verify-cache.json` : undefined;
		let cache: Record<string, [number, number, string]> = {};
		try {
			if (cachePath && (await adapter.exists(cachePath))) cache = JSON.parse(await adapter.read(cachePath)) as typeof cache;
		} catch {
			cache = {};
		}
		const stats = new Map(files.map((file) => [file.path, file.stat]));
		const nextCache: typeof cache = {};
		let reused = 0;
		const localMd5 = async (path: string) => {
			const stat = stats.get(path);
			const known = cache[path];
			if (stat && known && known[0] === stat.size && known[1] === stat.mtime) {
				reused++;
				nextCache[path] = known;
				return known[2];
			}
			const source = await openDesktopSource(adapter.getFullPath(path));
			try {
				const md5 = (await source.md5()).toLowerCase();
				if (stat) nextCache[path] = [stat.size, stat.mtime, md5];
				return md5;
			} finally {
				await source.close();
			}
		};

		const totalBytes = plan.toHash.reduce((sum, item) => sum + (sizes.get(item.path) ?? 0), 0);
		const mismatched: string[] = [];
		const noRemoteChecksum: string[] = [];
		const unreadable: string[] = [];
		let matched = 0;
		let doneBytes = 0;
		let lastShown = 0;
		for (const [index, item] of plan.toHash.entries()) {
			if (Date.now() - lastShown > 500) {
				lastShown = Date.now();
				const percent = totalBytes ? Math.floor((doneBytes / totalBytes) * 100) : 100;
				notice.setMessage(`Verifying against Google Drive: ${index}/${plan.toHash.length} files (${percent}%)`);
				await new Promise((resolve) => window.setTimeout(resolve, 0));
			}
			doneBytes += sizes.get(item.path) ?? 0;
			if (!item.remoteMd5) {
				noRemoteChecksum.push(item.path);
				continue;
			}
			try {
				if ((await localMd5(item.path)) === item.remoteMd5.toLowerCase()) matched++;
				else {
					mismatched.push(item.path);
					t.settings.driveIdToPath[item.id] = item.path;
				}
			} catch {
				unreadable.push(item.path);
			}
		}

		// Queue what needs uploading again, unless something queued it meanwhile.
		let queued = 0;
		for (const path of mismatched) {
			if (!t.settings.operations[path]) { t.settings.operations[path] = 'modify'; queued++; }
		}
		for (const path of plan.missing) {
			if (!t.settings.operations[path]) { t.settings.operations[path] = 'create'; queued++; }
		}
		if (queued) await t.saveSettings();

		const section = (title: string, paths: string[]) => [`\n${title}: ${paths.length}`, ...paths.map((path) => `  ${path}`)];
		const report = [
			`Verified at ${new Date().toISOString()}`,
			`Local files checked: ${files.length}`,
			`Identical on Google Drive (MD5 match): ${matched}`,
			`Local MD5 reused from an earlier run (file unchanged since): ${reused}`,
			...section('Different on Google Drive, queued as modify', mismatched),
			...section('Not on Google Drive, queued as create', plan.missing),
			...section('Already waiting in the push queue, not compared', plan.alreadyQueued),
			...section('On Google Drive without a checksum, not compared', noRemoteChecksum),
			...section('Could not be read locally', unreadable),
			...section('On Google Drive with no local file, left alone', remoteOnly),
		];
		if (dir) await adapter.write(`${dir}/verify-report.log`, report.join('\n') + '\n');
		if (cachePath) await adapter.write(cachePath, JSON.stringify(nextCache));

		const problems = mismatched.length + plan.missing.length;
		new Notice(
			problems
				? `Verification done: ${matched} identical, ${mismatched.length} different, ${plan.missing.length} missing. They are queued; push to fix them. See verify-report.log in the plugin folder.`
				: `Verification done: all ${matched} compared files are identical on Google Drive. See verify-report.log in the plugin folder.`,
			0,
		);
	} catch (error) {
		console.error('Google Drive verification failed', error);
		try {
			if (reportPath) await adapter.write(reportPath, `Verification at ${new Date().toISOString()} stopped with an error\n${error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ''}` : String(error)}\n`);
		} catch {
			// The console already has the error.
		}
		new Notice('Verification stopped with an error. Nothing was changed on Google Drive.');
	} finally {
		t.abortSync(notice);
	}
};
