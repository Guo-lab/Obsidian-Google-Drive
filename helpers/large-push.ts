import { FileSystemAdapter, Platform } from 'obsidian';
import type ObsidianGoogleDrive from '../main';
import { openDesktopSource } from './desktop-source';
import { durableUpload } from './durable-upload';
import { UPLOAD_CHUNK_SIZE } from './resumable-upload';
import { sendUploadRequest } from './requests';

// Files of 32 MiB or more are streamed from disk through a resumable session.
export const LARGE_FILE_THRESHOLD = 32 * 1024 * 1024;

export function shouldUseLargeUpload(t: ObsidianGoogleDrive, path: string, size: number): boolean {
  return Boolean(t.settings.pendingUploads[path]) ||
    (Platform.isDesktopApp && t.app.vault.adapter instanceof FileSystemAdapter && size >= LARGE_FILE_THRESHOLD);
}

export async function pushLargeFile(
  t: ObsidianGoogleDrive,
  path: string,
  metadata: Record<string, unknown>,
  fileId?: string,
): Promise<string> {
  const adapter = t.app.vault.adapter;
  if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) {
    throw new Error('A pending large upload requires the desktop filesystem');
  }
  const source = await openDesktopSource(adapter.getFullPath(path));
  try {
    return await durableUpload({
      source,
      request: (request) => sendUploadRequest(t, request),
      metadata,
      fileId,
      chunkSize: UPLOAD_CHUNK_SIZE,
      pending: t.settings.pendingUploads[path],
      savePending: async (pending) => {
        t.settings.pendingUploads[path] = pending;
        await t.saveSettings();
      },
      recordUploadedId: async (id) => {
      const previousPath = t.settings.driveIdToPath[id];
      const previousOperation = t.settings.operations[path];
      const pending = t.settings.pendingUploads[path];
      t.settings.driveIdToPath[id] = path;
      t.settings.operations[path] = t.app.vault.getFileByPath(path) ? 'modify' : 'delete';
      delete t.settings.pendingUploads[path];
      try {
        await t.saveSettings();
      } catch (error) {
        if (previousPath === undefined) delete t.settings.driveIdToPath[id];
        else t.settings.driveIdToPath[id] = previousPath;
        if (previousOperation === undefined) delete t.settings.operations[path];
        else t.settings.operations[path] = previousOperation;
        if (pending) t.settings.pendingUploads[path] = pending;
        throw error;
      }
    },
    getChecksum: t.drive.getChecksum,
    });
  } finally {
    await source.close();
  }
}
