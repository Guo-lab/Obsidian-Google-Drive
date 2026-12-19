import { expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { openDesktopSource } from '../helpers/desktop-source';

it('reads ranges, hashes in blocks, and detects changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'drive-source-'));
    const filename = join(dir, 'sample.bin');
    const bytes = Buffer.alloc(1024 * 1024 + 7, 97);
    bytes.write('abcdef');
    await writeFile(filename, bytes);
    const source = await openDesktopSource(filename);
    try {
        expect(source.size).toBe(bytes.length);
        expect(Buffer.from(await source.read(1, 3)).toString()).toBe('bcd');
        expect(await source.md5()).toBe(createHash('md5').update(bytes).digest('hex'));
        await expect(source.read(bytes.length - 1, 2)).rejects.toThrow('Invalid upload range');
        await writeFile(filename, 'changed');
        await expect(source.assertUnchanged()).rejects.toThrow('Upload source changed');

    } finally {
        await source.close();
        await rm(dir, { recursive: true, force: true });

    }
})