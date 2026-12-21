import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', () => ({ FileSystemAdapter: class {}, Notice: class {}, Platform: { isDesktopApp: true }, requestUrl: vi.fn() }));

import { planVerification } from '../helpers/verify-all';

const file = (id: string, path: string, md5?: string, extra: Record<string, string> = {}) =>
	({ id, md5Checksum: md5, mimeType: 'video/mp4', properties: { path, ...extra } });

describe('planVerification', () => {
	it('pairs local files with Drive copies by recorded ID, then by path', () => {
		const plan = planVerification(
			['a.md', 'b.md', 'c.md'],
			{ id1: 'a.md', gone: 'b.md' },
			[file('id1', 'old-name.md', 'aaa'), file('id2', 'b.md', 'bbb')],
			{},
		);
		expect(plan.toHash).toEqual([
			{ path: 'a.md', id: 'id1', remoteMd5: 'aaa' },
			{ path: 'b.md', id: 'id2', remoteMd5: 'bbb' },
		]);
		expect(plan.missing).toEqual(['c.md']);
	});

	it('leaves queued files to the next push', () => {
		const plan = planVerification(['a.md'], { id1: 'a.md' }, [file('id1', 'a.md', 'aaa')], { 'a.md': 'modify' });
		expect(plan.alreadyQueued).toEqual(['a.md']);
		expect(plan.toHash).toEqual([]);
	});

	it('reports Drive files with no local file, ignoring folders and config files', () => {
		const plan = planVerification(
			['a.md'],
			{ id1: 'a.md' },
			[
				file('id1', 'a.md', 'aaa'),
				file('id2', 'orphan.md', 'ooo'),
				{ id: 'id3', mimeType: 'application/vnd.google-apps.folder', properties: { path: 'folder' } },
				file('id4', '.obsidian/app.json', 'ccc', { config: 'true' }),
			],
			{},
		);
		expect(plan.remoteOnly).toEqual(['orphan.md']);
	});
});
