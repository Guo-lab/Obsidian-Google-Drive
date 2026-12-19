import { describe, expect, it, vi } from 'vitest';
import { durableUpload, type DurableUploadOptions } from '../helpers/durable-upload';
import type { UploadRequest, UploadResponse } from '../helpers/resumable-upload';

const url = 'https://www.googleapis.com/session';
const source = () => ({
  size: 7,
  read: async (_offset: number, length: number) => new ArrayBuffer(length),
  md5: async () => 'abc',
  assertUnchanged: async () => {},
  close: async () => {},
});

const options = (): DurableUploadOptions => ({
  source: source(),
  request: async () => ({ status: 500, headers: {} }),
  metadata: {},
  chunkSize: 256 * 1024,
  savePending: async () => {},
  recordUploadedId: async () => {},
  getChecksum: async () => 'abc',
});

describe('durable upload', () => {
  it('persists the session before sending bytes and the ID before verification', async () => {
    const events: string[] = [];
    const o = options();
    o.request = async (r: UploadRequest): Promise<UploadResponse> => {
      events.push(r.method);
      return r.method === 'POST' ? { status: 200, headers: { Location: url } } : { status: 200, headers: {}, json: { id: 'id' } };
    };
    o.savePending = async (p) => { events.push('save'); expect(p).toMatchObject({ url, size: 7, checksum: 'abc' }); };
    o.recordUploadedId = async () => { events.push('record'); };
    o.getChecksum = async () => { events.push('checksum'); return 'abc'; };
    expect(await durableUpload(o)).toBe('id');
    expect(events).toEqual(['POST', 'save', 'PUT', 'record', 'checksum']);
  });
  it('does not send bytes when session persistence fails', async () => {
    const o = options();
    o.request = vi.fn(async () => ({ status: 200, headers: { Location: url } }));
    o.savePending = async () => { throw new Error('save failed'); };
    await expect(durableUpload(o)).rejects.toThrow('save failed');
    expect(o.request).toHaveBeenCalledTimes(1);
  });
  it('rejects a changed source before probing a pending session', async () => {
    const o = options();
    o.pending = { url, size: 7, checksum: 'different' };
    o.request = vi.fn(o.request);
    await expect(durableUpload(o)).rejects.toThrow('changed');
    expect(o.request).not.toHaveBeenCalled();
  });
  it('recovers a completed saved session without starting another', async () => {
    const o = options();
    o.pending = { url, size: 7, checksum: 'abc' };
    o.request = vi.fn(async () => ({ status: 200, headers: {}, json: { id: 'id' } }));
    o.recordUploadedId = vi.fn(o.recordUploadedId);
    expect(await durableUpload(o)).toBe('id');
    expect(o.request).toHaveBeenCalledTimes(1);
    expect(o.recordUploadedId).toHaveBeenCalledWith('id');
  });
});
