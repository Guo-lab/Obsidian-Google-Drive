import type { DesktopSource } from './desktop-source';
import { uploadResumable, type SendUploadRequest } from './resumable-upload';
import { uploadWithVerification } from './verified-upload';

export interface PendingUpload {
  url: string;
  size: number;
  checksum: string;
  fileId?: string;
}

export interface DurableUploadOptions {
  source: DesktopSource;
  request: SendUploadRequest;
  metadata: Record<string, unknown>;
  fileId?: string;
  chunkSize: number;
  pending?: PendingUpload;
  savePending: (pending: PendingUpload) => Promise<void>;
  recordUploadedId: (id: string) => Promise<void>;
  getChecksum: (id: string) => Promise<string | undefined>;
}

export async function durableUpload(options: DurableUploadOptions): Promise<string> {
  return uploadWithVerification({
    source: options.source,
    upload: async (checksum) => {
      const pending = options.pending;
      if (pending && (pending.size !== options.source.size || pending.checksum !== checksum || pending.fileId !== options.fileId)) {
        throw new Error('Local file or upload target changed while a session was pending');
      }
      await options.source.assertUnchanged();
      return uploadResumable({
        source: options.source,
        request: options.request,
        metadata: options.metadata,
        fileId: options.fileId,
        chunkSize: options.chunkSize,
        resumeUrl: pending?.url,
        onSession: (url) => options.savePending({ url, size: options.source.size, checksum, fileId: options.fileId }),
      });
    },
    recordUploadedId: options.recordUploadedId,
    getChecksum: options.getChecksum,
  });
}
