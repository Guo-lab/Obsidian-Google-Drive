import type { DesktopSource } from './desktop-source';

export interface VerifiedUploadOptions {
    source: DesktopSource;
    upload: (checksum: string) => Promise<string>;
    recordUploadedId: (id: string) => Promise<void>;
    getChecksum: (id: string) => Promise<string | undefined>;
}

export async function uploadWithVerification(options: VerifiedUploadOptions): Promise<string> {
    const localChecksum = await options.source.md5();
    const id = await options.upload(localChecksum);
    // Record the ID before verification so a failed check can be retried as an update.
    await options.recordUploadedId(id);
    await options.source.assertUnchanged();
    const remoteChecksum = await options.getChecksum(id);
    if (!remoteChecksum || remoteChecksum.toLowerCase() !== localChecksum.toLowerCase()) {
        throw new Error('Google Drive checksum did not match the local file');
    }
    await options.source.assertUnchanged();
    return id;
}
