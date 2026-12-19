// 128 MiB: a power of two and a multiple of Google Drive's 256 KiB chunk unit.
export const UPLOAD_CHUNK_SIZE = 128 * 1024 * 1024;

export interface ChunkSource {
    size: number;
    read(offset: number, length: number): Promise<ArrayBuffer>;
}

export interface UploadResponse {
    status: number;
    headers: Record<string, string>;
    json?: { id?: string };
}

export interface UploadRequest {
    url: string;
    method: 'POST' | 'PATCH' | 'PUT';
    headers: Record<string, string>;
    contentType?: string;
    body?: string | ArrayBuffer;
}

export type SendUploadRequest = (request: UploadRequest) => Promise<UploadResponse>;

const getHeader = (headers: Record<string, string>, name: string): string | undefined =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];

export interface ResumableOptions {
    source: ChunkSource;
    request: SendUploadRequest;
    metadata: Record<string, unknown>;
    fileId?: string;
    chunkSize?: number;
    resumeUrl?: string;
    onSession?: (url: string) => Promise<void>;
}

export async function uploadResumable(options: ResumableOptions): Promise<string> {
    const { source, request, metadata, fileId } = options;
    const chunkSize = options.chunkSize ?? UPLOAD_CHUNK_SIZE;
    if (!Number.isSafeInteger(source.size) || source.size <= 0 || !Number.isSafeInteger(chunkSize) || chunkSize <= 0 || chunkSize % (256 * 1024) !== 0) {
        throw new Error('Invalid upload size');
    }
    let location = options.resumeUrl;
    if (!location) {
        const filePart = fileId ? `/${encodeURIComponent(fileId)}` : '';
        const url = `https://www.googleapis.com/upload/drive/v3/files${filePart}?uploadType=resumable&fields=id`;
        const start = await request({
            url,
            method: fileId ? 'PATCH' : 'POST',
            headers: { 'X-Upload-Content-Length': String(source.size), 'X-Upload-Content-Type': 'application/octet-stream' },
            contentType: 'application/json',
            body: JSON.stringify(metadata),
        });
        if (start.status < 200 || start.status >= 300) throw new Error(`Could not start resumable upload (${start.status})`);
        location = getHeader(start.headers, 'location');
        if (!location) throw new Error('Resumable upload did not return a session URL');
    }
    const session = new URL(location);
    if (session.protocol !== 'https:' || session.username || session.password || (session.port && session.port !== '443') || !(session.hostname === 'googleapis.com' || session.hostname.endsWith('.googleapis.com'))) {
        throw new Error('Unexpected upload session host');
    }

    const sessionUrl = session.toString();
    if (!options.resumeUrl) await options.onSession?.(sessionUrl);
    const probe = () => request({
        url: sessionUrl,
        method: 'PUT',
        headers: { 'Content-Range': `bytes */${source.size}` },
        contentType: 'application/octet-stream',
        body: new ArrayBuffer(0),
    });
    let offset = 0;
    if (options.resumeUrl) {
        const status = await probe();
        if (status.status === 200 || status.status === 201) {
            if (!status.json?.id) throw new Error('Incomplete upload response');
            return status.json.id;
        }
        if (status.status !== 308) throw new Error(`Could not resume upload (${status.status})`);
        const range = getHeader(status.headers, 'range');
        const match = range?.match(/^bytes=0-(\d+)$/i);
        offset = match ? Number(match[1]) + 1 : 0;
        if ((range && !match) || !Number.isSafeInteger(offset) || offset > source.size) throw new Error('Invalid resumable upload range');
    }
    let stalls = 0;
    while (offset < source.size) {
        const length = Math.min(chunkSize, source.size - offset);
        const body = await source.read(offset, length);
        if (body.byteLength !== length) throw new Error('Could not read the complete upload chunk');
        let response: UploadResponse;
        try {
            response = await request({
                url: sessionUrl,
                method: 'PUT',
                headers: { 'Content-Range': `bytes ${offset}-${offset + length - 1}/${source.size}` },
                contentType: 'application/octet-stream',
                body,
            });
        } catch {
            response = await probe();
        }
        if (response.status === 429 || response.status >= 500) response = await probe();
        if (response.status === 200 || response.status === 201) {
            if (offset + length !== source.size || !response.json?.id) throw new Error('Incomplete upload response');
            return response.json.id;
        }
        if (response.status !== 308) throw new Error(`Chunk upload failed (${response.status})`);
        const range = getHeader(response.headers, 'range');
        const match = range?.match(/^bytes=0-(\d+)$/i);
        const next = match ? Number(match[1]) + 1 : 0;
        if ((range && !match) || !Number.isSafeInteger(next) || next < offset || next > offset + length) throw new Error('Invalid resumable upload range');
        stalls = next === offset ? stalls + 1 : 0;
        if (stalls > 2) throw new Error('Resumable upload made no progress');
        offset = next;
    }
    const result = await probe();
    if ((result.status === 200 || result.status === 201) && result.json?.id) return result.json.id;
    throw new Error('Resumable upload did not finish');
}
