import { expect, it, vi } from 'vitest';
import { uploadWithVerification } from '../helpers/verified-upload';

const makeSource = () => ({
    size: 1,
    read: async () => new ArrayBuffer(1),
    md5: vi.fn(async () => '0123456789abcdef0123456789abcdef'),
    assertUnchanged: vi.fn(async () => {}),
    close: async () => {},
});

it('records the ID and verifies the remote checksum', async () => {
    const source = makeSource();
    const record = vi.fn(async (_id: string) => {});
    const getChecksum = vi.fn(async () => '0123456789ABCDEF0123456789ABCDEF');
    const id = await uploadWithVerification({ source, upload: async () => 'file-id', recordUploadedId: record, getChecksum });
    expect(id).toBe('file-id');
    expect(record).toHaveBeenCalledWith('file-id');
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(getChecksum.mock.invocationCallOrder[0]!);
    expect(source.assertUnchanged).toHaveBeenCalledTimes(2);
});

it.each([undefined, 'different'])('rejects an absent or mismatched checksum while recording the ID', async (checksum) => {
    const record = vi.fn(async (_id: string) => {});
    await expect(uploadWithVerification({ source: makeSource(), upload: async () => 'file-id', recordUploadedId: record, getChecksum: async () => checksum })).rejects.toThrow('checksum');
    expect(record).toHaveBeenCalledWith('file-id');
});

it('rejects a source changed during upload', async () => {
    const source = makeSource();
    source.assertUnchanged.mockRejectedValueOnce(new Error('source changed'));
    const record = vi.fn(async (_id: string) => {});
    const getChecksum = vi.fn(async () => '0123456789abcdef0123456789abcdef');
    await expect(uploadWithVerification({ source, upload: async () => 'file-id', recordUploadedId: record, getChecksum })).rejects.toThrow('source changed');
    expect(record).toHaveBeenCalledWith('file-id');
    expect(getChecksum).not.toHaveBeenCalled();
});
