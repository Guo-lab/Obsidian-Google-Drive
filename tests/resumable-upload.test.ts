import { describe, expect, it, vi } from 'vitest';
import { uploadResumable, type UploadRequest, type UploadResponse } from '../helpers/resumable-upload';

const chunkSize = 256 * 1024;
const source = () => ({ size: chunkSize + 7, read: vi.fn(async (_offset: number, length: number) => new ArrayBuffer(length)) });

describe('resumable upload', () => {
    it('uploads chunks and returns the final ID', async () => {
        const calls: UploadRequest[] = [];
        const request = async (r: UploadRequest): Promise<UploadResponse> => { calls.push(r); if (calls.length === 1) return { status: 200, headers: { Location: 'https://www.googleapis.com/upload/session' } }; if (calls.length === 2) return { status: 308, headers: { Range: `bytes=0-${chunkSize - 1}` } }; return { status: 201, headers: {}, json: { id: 'file-id' } }; };
        const result = await uploadResumable({ source: source(), request, metadata: { name: 'example' }, chunkSize });
        expect(result).toBe('file-id');
        expect(calls.map((r) => r.method)).toEqual(['POST', 'PUT', 'PUT']);
        expect(calls[1]!.headers['Content-Range']).toBe(`bytes 0-${chunkSize - 1}/${chunkSize + 7}`);
        expect(calls[2]!.headers['Content-Range']).toBe(`bytes ${chunkSize}-${chunkSize + 6}/${chunkSize + 7}`);

    });
    it('rejects an untrusted session host', async () => {
        const request = vi.fn(async () => ({ status: 200, headers: { Location: 'https://example.com/session' } }));
        await expect(uploadResumable({ source: source(), request, metadata: {}, chunkSize })).rejects.toThrow('Unexpected upload session host');

    });
    it('rejects an invalid acknowledged range', async () => {
        const request = vi.fn().mockResolvedValueOnce({ status: 200, headers: { Location: 'https://www.googleapis.com/session' } }).mockResolvedValue({ status: 308, headers: { Range: 'bytes=0-9999999' } });
        await expect(uploadResumable({ source: source(), request, metadata: {}, chunkSize })).rejects.toThrow('Invalid resumable upload range');

    });
    it('stops when the server makes no progress', async () => {
        const request = vi.fn().mockResolvedValueOnce({ status: 200, headers: { Location: 'https://www.googleapis.com/session' } }).mockResolvedValue({ status: 308, headers: {} });
        await expect(uploadResumable({ source: source(), request, metadata: {}, chunkSize })).rejects.toThrow('Resumable upload made no progress');

    });
});it('probes after a lost chunk response and resumes at the acknowledged offset', async () => {
    const calls: UploadRequest[] = [];
    const request = async (r: UploadRequest): Promise<UploadResponse> => {
        calls.push(r);
        if (calls.length === 1) return { status: 200, headers: { Location: 'https://www.googleapis.com/session' } };
        if (calls.length === 2) throw new Error('connection lost');
        if (calls.length === 3) return { status: 308, headers: { Range: `bytes=0-${chunkSize - 1}` } };
        return { status: 201, headers: {}, json: { id: 'file-id' } };
    };
    expect(await uploadResumable({ source: source(), request, metadata: {}, chunkSize })).toBe('file-id');
    expect(calls[2]?.headers['Content-Range']).toBe(`bytes */${chunkSize + 7}`);
    expect(calls[3]?.headers['Content-Range']).toBe(`bytes ${chunkSize}-${chunkSize + 6}/${chunkSize + 7}`);
});

it('recovers a completed upload when its final response was lost', async () => {
    const calls: UploadRequest[] = [];
    const request = async (r: UploadRequest): Promise<UploadResponse> => {
        calls.push(r);
        if (calls.length === 1) return { status: 200, headers: { Location: 'https://www.googleapis.com/session' } };
        if (calls.length === 2) return { status: 308, headers: { Range: `bytes=0-${chunkSize - 1}` } };
        if (calls.length === 3) throw new Error('connection lost');
        return { status: 200, headers: {}, json: { id: 'file-id' } };
    };
    expect(await uploadResumable({ source: source(), request, metadata: {}, chunkSize })).toBe('file-id');
    expect(calls[3]?.headers['Content-Range']).toBe(`bytes */${chunkSize + 7}`);
});
it('resumes a saved session from the acknowledged offset', async () => {
  const calls: UploadRequest[] = [];
  const request = async (r: UploadRequest): Promise<UploadResponse> => {
    calls.push(r);
    if (calls.length === 1) return { status: 308, headers: { Range: `bytes=0-${chunkSize - 1}` } };
    return { status: 200, headers: {}, json: { id: 'file-id' } };
  };
  const onSession = vi.fn();
  const id = await uploadResumable({ source: source(), request, metadata: {}, chunkSize, resumeUrl: 'https://www.googleapis.com/session', onSession });
  expect(id).toBe('file-id');
  expect(calls[0]!.headers?.['Content-Range']).toBe(`bytes */${chunkSize + 7}`);
  expect(calls[1]!.headers?.['Content-Range']).toBe(`bytes ${chunkSize}-${chunkSize + 6}/${chunkSize + 7}`);
  expect(onSession).not.toHaveBeenCalled();
});
