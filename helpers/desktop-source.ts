import type { ChunkSource } from './resumable-upload';

export interface DesktopSource extends ChunkSource {
    md5(): Promise<string>;
    assertUnchanged(): Promise<void>;
    close(): Promise<void>;
}

export async function openDesktopSource(path: string): Promise<DesktopSource> {
    const fs = await import('fs');
    const crypto = await import('crypto');
    const handle = await fs.promises.open(path, 'r');
    try {
        const initial = await handle.stat();
        if (!initial.isFile()) throw new Error('Upload source is not a file');
        const assertUnchanged = async () => {
            const same = (stat: typeof initial) => stat.dev === initial.dev && stat.ino === initial.ino && stat.size === initial.size && stat.mtimeMs === initial.mtimeMs && stat.ctimeMs === initial.ctimeMs;
            if (!same(await handle.stat()) || !same(await fs.promises.stat(path))) throw new Error('Upload source changed during sync');

        };
        const read = async (offset: number, length: number): Promise<ArrayBuffer> => {
            if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > initial.size) throw new Error('Invalid upload range');
            const buffer = new Uint8Array(length);
            let used = 0;
            while (used < length) {
                const result = await handle.read(buffer, used, length - used, offset + used);
                if (result.bytesRead === 0) throw new Error('Upload source ended unexpectedly');
                used += result.bytesRead;

            }
            return buffer.buffer;

        };
        const md5 = async () => {
            await assertUnchanged();
            const hash = crypto.createHash('md5');
            const step = 1024 * 1024;
            for (let offset = 0; offset < initial.size; offset += step) {
                hash.update(new Uint8Array(await read(offset, Math.min(step, initial.size - offset))));

            }
            await assertUnchanged();
            return hash.digest('hex');

        };
        return { size: initial.size, read, md5, assertUnchanged, close: () => handle.close() };

    } catch (error) {
        await handle.close();
        throw error;

    }

}