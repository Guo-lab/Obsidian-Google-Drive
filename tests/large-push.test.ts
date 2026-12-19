import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type ObsidianGoogleDrive from '../main';
import type { UploadRequest } from '../helpers/resumable-upload';
const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('obsidian', () => ({
  Platform: { isDesktopApp: true },
  FileSystemAdapter: class { constructor(public root: string) {} getFullPath(path: string) { return this.root + '/' + path; } },
}));
vi.mock('../helpers/requests', () => ({ sendUploadRequest: mocks.request }));
import { FileSystemAdapter, Platform } from 'obsidian';
import { LARGE_FILE_THRESHOLD, pushLargeFile, shouldUseLargeUpload } from '../helpers/large-push';
let directory = '';
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = ''; vi.resetAllMocks(); });
async function setup(checksum?: string) {
  directory = await mkdtemp(join(tmpdir(), 'large-push-test-'));
  const bytes = Buffer.from('sample content');
  await writeFile(join(directory, 'sample.bin'), bytes);
  const digest = createHash('md5').update(bytes).digest('hex');
  const settings = { pendingUploads: {}, operations: { 'sample.bin': 'create' }, driveIdToPath: {} };
  const plugin = {
    app: { vault: { adapter: new (FileSystemAdapter as unknown as new (root: string) => FileSystemAdapter)(directory), getFileByPath: vi.fn(() => ({})) } },
    settings,
    saveSettings: vi.fn(async () => {}),
    drive: { getChecksum: vi.fn(async () => checksum ?? digest) },
  } as unknown as ObsidianGoogleDrive;
  return { plugin, settings, bytes, digest };
}
describe('large push integration', () => {
  it('selects desktop large files and pending sessions', async () => {
    const { plugin } = await setup();
    expect(shouldUseLargeUpload(plugin, 'sample.bin', LARGE_FILE_THRESHOLD - 1)).toBe(false);
    expect(shouldUseLargeUpload(plugin, 'sample.bin', LARGE_FILE_THRESHOLD)).toBe(true);
    (Platform as { isDesktopApp: boolean }).isDesktopApp = false;
    expect(shouldUseLargeUpload(plugin, 'sample.bin', LARGE_FILE_THRESHOLD)).toBe(false);
    plugin.settings.pendingUploads['sample.bin'] = { url: 'https://www.googleapis.com/session', size: 1, checksum: 'x' };
    expect(shouldUseLargeUpload(plugin, 'sample.bin', 1)).toBe(true);
    (Platform as { isDesktopApp: boolean }).isDesktopApp = true;
  });
  it('persists a session and records a created ID before checksum validation', async () => {
    const { plugin, settings, bytes, digest } = await setup();
    const calls: UploadRequest[] = [];
    mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => {
      calls.push(request);
      if (request.method === 'POST') return { status: 200, headers: { location: 'https://www.googleapis.com/session' } };
      expect(settings.pendingUploads).toHaveProperty('sample.bin');
      expect(Buffer.from(request.body as ArrayBuffer)).toEqual(bytes);
      return { status: 200, headers: {}, json: { id: 'remote-id' } };
    });
    plugin.drive.getChecksum = vi.fn(async () => {
      expect(settings.driveIdToPath).toEqual({ 'remote-id': 'sample.bin' });
      expect(settings.operations['sample.bin']).toBe('modify');
      expect(settings.pendingUploads).toEqual({});
      return digest;
    });
    await expect(pushLargeFile(plugin, 'sample.bin', { name: 'sample.bin' })).resolves.toBe('remote-id');
    expect(calls.map((call) => call.method)).toEqual(['POST', 'PUT']);
    expect(plugin.saveSettings).toHaveBeenCalledTimes(2);
  });
  it('retains an update operation and ID when checksum validation fails', async () => {
    const { plugin, settings } = await setup('wrong');
    mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => request.method === 'POST'
      ? { status: 200, headers: { location: 'https://www.googleapis.com/session' } }
      : { status: 200, headers: {}, json: { id: 'remote-id' } });
    await expect(pushLargeFile(plugin, 'sample.bin', {})).rejects.toThrow('checksum');
    expect(settings.driveIdToPath).toEqual({ 'remote-id': 'sample.bin' });
    expect(settings.operations['sample.bin']).toBe('modify');
  });
  it.each([true, false])('records a follow-up when the path exists: %s', async (exists) => {
    const { plugin, settings, digest } = await setup();
    mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => {
      if (request.method === 'POST') return { status: 200, headers: { location: 'https://www.googleapis.com/session' } };
      delete (settings.operations as Record<string, string>)['sample.bin'];
      if (!exists) vi.mocked(plugin.app.vault.getFileByPath).mockReturnValue(null);
      return { status: 200, headers: {}, json: { id: 'remote-id' } };
    });
    plugin.drive.getChecksum = vi.fn(async () => {
      expect(settings.driveIdToPath).toEqual({ 'remote-id': 'sample.bin' });
      expect(settings.operations['sample.bin']).toBe(exists ? 'modify' : 'delete');
      expect(settings.pendingUploads).toEqual({});
      return digest;
    });
    await expect(pushLargeFile(plugin, 'sample.bin', {})).resolves.toBe('remote-id');
  });
  it('keeps a pending session when upload fails', async () => {
    const { plugin, settings } = await setup();
    mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => request.method === 'POST'
      ? { status: 200, headers: { location: 'https://www.googleapis.com/session' } }
      : { status: 403, headers: {} });
    await expect(pushLargeFile(plugin, 'sample.bin', {})).rejects.toThrow();
    expect(settings.pendingUploads).toHaveProperty('sample.bin');
    expect(settings.operations['sample.bin']).toBe('create');
  });
  it('starts updates with PATCH to the target ID', async () => {
    const { plugin } = await setup();
    const calls: UploadRequest[] = [];
    mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => {
      calls.push(request);
      return request.method === 'PATCH'
        ? { status: 200, headers: { location: 'https://www.googleapis.com/session' } }
        : { status: 200, headers: {}, json: { id: 'target-id' } };
    });
    await expect(pushLargeFile(plugin, 'sample.bin', {}, 'target-id')).resolves.toBe('target-id');
    expect(calls[0]?.method).toBe('PATCH');
    expect(calls[0]?.url).toContain('/files/target-id?');
  });
	it('retains the session if saving the completed ID fails', async () => {
		const { plugin, settings } = await setup();
		plugin.saveSettings = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('save failed'));
		mocks.request.mockImplementation(async (_plugin, request: UploadRequest) => request.method === 'POST'
			? { status: 200, headers: { location: 'https://www.googleapis.com/session' } }
			: { status: 200, headers: {}, json: { id: 'remote-id' } });
		await expect(pushLargeFile(plugin, 'sample.bin', {})).rejects.toThrow('save failed');
		expect(settings.pendingUploads).toHaveProperty('sample.bin');
		expect(settings.driveIdToPath).toEqual({});
		expect(settings.operations['sample.bin']).toBe('create');
	});

});
