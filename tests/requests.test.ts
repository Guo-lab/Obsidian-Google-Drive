import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
	notices: [] as string[],
	requestUrl: vi.fn(),
}));

vi.mock('obsidian', () => ({
	Notice: class {
		constructor(message: string) {
			mocks.notices.push(message);
		}
	},
	requestUrl: mocks.requestUrl,
}));

import { getDriveAgent, refreshAccessToken, sendUploadRequest } from '../helpers/requests';

const response = (status: number, json: unknown = {}, text = '') => ({
	status,
	headers: {},
	arrayBuffer: new ArrayBuffer(0),
	json,
	text,
});

const createPlugin = () => ({
	accessToken: { token: '', expiresAt: 0 },
	settings: {
		refreshToken: 'saved-token',
		clientId: 'custom-client-id',
		clientSecret: 'custom-client-secret',
		accessTokenUrl: 'https://tokens.example.com/access',
	},
	saveSettings: vi.fn(async () => undefined),
});

describe('refreshAccessToken', () => {
	beforeEach(() => {
		mocks.notices.length = 0;
		mocks.requestUrl.mockReset();
	});

	it.each([400, 401, 403])(
		'keeps credentials when a token is rejected with HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();
			plugin.accessToken = { token: 'cached-access', expiresAt: 1234 };

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.accessToken).toEqual({
				token: 'cached-access',
				expiresAt: 1234,
			});
			expect(plugin.saveSettings).not.toHaveBeenCalled();
		},
	);

	it.each([429, 500, 503])(
		'keeps the token after transient HTTP %s',
		async (status) => {
			mocks.requestUrl.mockResolvedValue(response(status));
			const plugin = createPlugin();

			await refreshAccessToken(plugin as never);

			expect(plugin.settings.refreshToken).toBe('saved-token');
			expect(plugin.saveSettings).not.toHaveBeenCalled();
			expect(mocks.notices.at(-1)).toContain('please try again');
		},
	);

	it('does not clear the saved token when a replacement token is rejected', async () => {
		mocks.requestUrl.mockResolvedValue(response(401));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never, 'replacement-token');

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.accessToken).toEqual({ token: '', expiresAt: 0 });
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('keeps the token after a network failure', async () => {
		mocks.requestUrl.mockRejectedValue(new Error('offline'));
		const plugin = createPlugin();

		await refreshAccessToken(plugin as never);

		expect(plugin.settings.refreshToken).toBe('saved-token');
		expect(plugin.saveSettings).not.toHaveBeenCalled();
	});

	it('stores a successful access token and expiry', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(1_000);
		mocks.requestUrl.mockResolvedValue(
			response(200, { access_token: 'access', expires_in: 3600 }),
		);
		const plugin = createPlugin();

		await expect(refreshAccessToken(plugin as never)).resolves.toEqual({
			token: 'access',
			expiresAt: 3_601_000,
		});
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			{
				url: 'https://oauth2.googleapis.com/token',
				method: 'POST',
				contentType: 'application/x-www-form-urlencoded',
				body: new URLSearchParams({
					client_id: 'custom-client-id',
					client_secret: 'custom-client-secret',
					grant_type: 'refresh_token',
					refresh_token: 'saved-token',
				}).toString(),
				throw: false,
			},
		);
	});

	it('uses the configured endpoint unless both custom credentials exist', async () => {
		mocks.requestUrl.mockResolvedValue(
			response(200, { access_token: 'access', expires_in: 3600 }),
		);
		const plugin = createPlugin();
		plugin.settings.clientSecret = '';

		await refreshAccessToken(plugin as never);

		expect(mocks.requestUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				url: 'https://tokens.example.com/access',
				contentType: 'application/json',
				body: JSON.stringify({
					refresh_token: 'saved-token',
					clientId: 'custom-client-id',
					clientSecret: '',
				}),
			}),
		);
	});
});

describe('getDriveAgent', () => {
	it('adds authorization and serializes JSON requests', async () => {
		mocks.requestUrl.mockResolvedValue(response(200, { id: 'file-id' }));
		const plugin = createPlugin();
		plugin.accessToken = {
			token: 'access-token',
			expiresAt: Date.now() + 3_600_000,
		};

		const result = await getDriveAgent(plugin as never)
			.post('drive/v3/files', { json: { name: 'note.md' } })
			.json<{ id: string }>();

		expect(result).toEqual({ id: 'file-id' });
		expect(mocks.requestUrl).toHaveBeenCalledWith(
			expect.objectContaining({
				url: 'https://www.googleapis.com/drive/v3/files',
				method: 'POST',
				headers: { Authorization: 'Bearer access-token' },
				body: '{"name":"note.md"}',
				contentType: 'application/json',
				throw: false,
			}),
		);
	});
});

describe("sendUploadRequest", () => {
	beforeEach(() => mocks.requestUrl.mockReset());
	it("refreshes a missing access token before resuming", async () => {
		const plugin = createPlugin();
		mocks.requestUrl.mockResolvedValueOnce(response(200, { access_token: "new-token", expires_in: 3600 }));
		mocks.requestUrl.mockResolvedValueOnce({ ...response(308), headers: { range: "bytes=0-9" } });
		const result = await sendUploadRequest(plugin as never, { url: "https://www.googleapis.com/upload/drive/v3/files", method: "PUT", headers: {}, contentType: "application/octet-stream", body: new ArrayBuffer(0) });
		expect(result.status).toBe(308);
		expect(result.headers.range).toBe("bytes=0-9");
		expect(mocks.requestUrl).toHaveBeenCalledTimes(2);
		expect((mocks.requestUrl.mock.calls[1]![0] as { headers: Record<string, string> }).headers.Authorization).toBe("Bearer new-token");
	});
	it("does not send to an untrusted host", async () => {
		const plugin = createPlugin();
		await expect(sendUploadRequest(plugin as never, { url: "https://example.com/upload", method: "PUT", headers: {}, contentType: "application/octet-stream", body: new ArrayBuffer(0) })).rejects.toThrow("Unexpected upload host");
		expect(mocks.requestUrl).not.toHaveBeenCalled();
	});
});

it("does not upload when token refresh fails", async () => {
	mocks.requestUrl.mockReset();
	const plugin = createPlugin();
	plugin.accessToken = { token: "expired", expiresAt: 0 };
	mocks.requestUrl.mockResolvedValueOnce(response(500));
	await expect(sendUploadRequest(plugin as never, { url: "https://www.googleapis.com/upload/drive/v3/files", method: "PUT", headers: {}, contentType: "application/octet-stream", body: new ArrayBuffer(0) })).rejects.toThrow("Google Drive access token unavailable");
	expect(mocks.requestUrl).toHaveBeenCalledTimes(1);
});
