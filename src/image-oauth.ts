import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { ProviderConfig } from "@oh-my-pi/pi-coding-agent";
import { abortable } from "./codex-response.js";

type ImageOAuth = NonNullable<ProviderConfig["oauth"]>;
type LoginCallbacks = Parameters<ImageOAuth["login"]>[0];
type StoredCredentials = Parameters<NonNullable<ImageOAuth["refreshToken"]>>[0];
interface Credentials {
	access: string;
	refresh: string;
	expires: number;
	accountId: string;
}

export const IMAGE_AUTH_PROVIDER = "codex-images";
// Public OAuth client used by the image-capable ChatGPT/Codex flow.
// This is a client identifier, not a secret. No Codex app helper is used.
const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTHORIZE_URL = "https://auth.openai.com/oauth/authorize";
const TOKEN_URL = "https://auth.openai.com/oauth/token";
const REDIRECT_URI = "http://localhost:1455/auth/callback";
const AUTH_CLAIM = "https://api.openai.com/auth";
const LOGIN_TIMEOUT_MS = 10 * 60_000;
const TOKEN_TIMEOUT_MS = 30_000;
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const LOGIN_HINT = `Run /login ${IMAGE_AUTH_PROVIDER} again.`;

class ImageOAuthDeniedError extends Error {
	constructor() { super(`Image OAuth authorization was denied. ${LOGIN_HINT}`); }
}

/** The provider answered and contradicts the expected account. Never retried or stored. */
class AccountMismatchError extends Error {}

class MetadataStatusError extends Error {
	constructor(readonly status: number) { super(); }
}

function isOpaque(token: string): boolean {
	// Never reinterpret a malformed JWT as an opaque credential.
	return typeof token === "string" && token.length <= MAX_TOKEN_RESPONSE_BYTES && /^[a-zA-Z0-9_~+/-]+=*$/.test(token);
}

function validatedAccountId(value: unknown): string {
	if (typeof value !== "string" || !value || value.length > 128 || /[^a-zA-Z0-9_-]/.test(value)) throw new Error();
	return value;
}

export function extractImageAccountId(token: string, metadata?: unknown): string {
	if (typeof token === "string" && token.startsWith("pending:")) {
		throw new Error("The ChatGPT account check for image login did not succeed. Your login was kept. Try again shortly. If this continues, run /login codex-images. No alternate account was used.");
	}
	try {
		if (isOpaque(token)) {
			if (metadata === token) throw new Error();
			return validatedAccountId(metadata);
		}
		if (typeof token !== "string" || token.length > MAX_TOKEN_RESPONSE_BYTES
			|| /[^a-zA-Z0-9_.-]/.test(token)) throw new Error();
		const parts = token.split(".");
		if (parts.length !== 3 || parts.some(part => !part)) throw new Error();
		const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		const accountId = payload?.[AUTH_CLAIM]?.chatgpt_account_id;
		if (metadata !== undefined && metadata !== accountId) throw new Error();
		// Routing hint only: OpenAI, not this client, authenticates the JWT.
		return validatedAccountId(accountId);
	} catch {
		throw new Error(`Image OAuth token has no valid ChatGPT account ID. ${LOGIN_HINT}`);
	}
}

export function parseImageOAuthCallback(input: string, state: string): string {
	try {
		if (input.length > 8192) throw new Error();
		const url = new URL(input.trim());
		const expected = new URL(REDIRECT_URI);
		if (url.origin !== expected.origin || url.pathname !== expected.pathname || url.username || url.password || url.hash
			|| url.searchParams.getAll("state").length !== 1 || url.searchParams.get("state") !== state) throw new Error();
		if (url.searchParams.has("error")) throw new ImageOAuthDeniedError();
		const codes = url.searchParams.getAll("code");
		if (codes.length !== 1 || !codes[0] || codes[0].length > 4096) throw new Error();
		return codes[0];
	} catch (error) {
		if (error instanceof ImageOAuthDeniedError) throw error;
		throw new Error("Invalid image OAuth callback. Paste the full redirect URL from this login attempt.");
	}
}

async function startCallback(state: string): Promise<{ server: Server; code: Promise<string> }> {
	let settle!: (code: string) => void;
	let reject!: (error: Error) => void;
	const code = new Promise<string>((resolve, rejectCode) => { settle = resolve; reject = rejectCode; });
	void code.catch(() => undefined);
	let consumed = false;
	const server = createServer((request, response) => {
		if (request.method !== "GET" || consumed) {
			response.writeHead(400).end("Invalid OAuth callback.");
			return;
		}
		try {
			const value = parseImageOAuthCallback(new URL(request.url ?? "/", REDIRECT_URI).href, state);
			consumed = true;
			response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
				.end("Image login completed. You can close this window.");
			settle(value);
		} catch (error) {
			// Do not reflect a code, state, or arbitrary query text into the page.
			response.writeHead(400).end("Invalid OAuth callback. Return to OMP and retry.");
			if (error instanceof ImageOAuthDeniedError) {
				consumed = true;
				reject(error);
			}
		}
	});
	server.headersTimeout = 15_000;
	server.requestTimeout = 15_000;
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(1455, "127.0.0.1", () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
		server.on("error", () => reject(new Error(`Image OAuth callback failed. ${LOGIN_HINT}`)));
		return { server, code };
	} catch {
		server.close();
		throw new Error("Image OAuth callback listener is unavailable.");
	}
}

async function oauthJson(url: string, options: RequestInit, deadline: AbortSignal) {
	const response = await abortable(fetch(url, { ...options, redirect: "error", signal: deadline }), deadline);
	if (response.status !== 200 || Number(response.headers.get("content-length")) > MAX_TOKEN_RESPONSE_BYTES || !response.body) {
		void response.body?.cancel().catch(() => undefined);
		throw new MetadataStatusError(response.status);
	}
	const reader = response.body.getReader();
	const blocks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			const { done, value } = await abortable(reader.read(), deadline);
			if (done) break;
			length += value.byteLength;
			if (length > MAX_TOKEN_RESPONSE_BYTES) throw new Error();
			blocks.push(value);
		}
	} finally {
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
	return JSON.parse(Buffer.concat(blocks).toString("utf8"));
}

function storedAccountId(credential: StoredCredentials): string {
	// Older stored JWTs may lack metadata. Opaque bearers have no independent claim to fall back to.
	const id = extractImageAccountId(credential.access, credential.accountId);
	if (id === credential.refresh || credential.access === credential.refresh) {
		throw new Error(`Invalid image OAuth credential. ${LOGIN_HINT}`);
	}
	return id;
}

type AccountHints = { account_id?: unknown; chatgpt_account_id?: unknown };

function checkIdentity(source: AccountHints, accountId: string): void {
	for (const value of [source.account_id, source.chatgpt_account_id]) {
		if (value != null && value !== accountId) throw new AccountMismatchError();
	}
}

type InventoryEntry = AccountHints & Record<string, unknown>;

/** Deactivated or inaccessible workspaces cannot own this bearer, so they do not make the choice ambiguous. */
function isUsable(entry: InventoryEntry): boolean {
	return (entry.is_deactivated ?? false) === false && (entry.can_access_with_session ?? true) === true;
}

async function resolveTokenAccount(
	tokens: AccountHints & { access_token: string; refresh_token: string }, deadline: AbortSignal, expected?: string,
): Promise<string> {
	const { access_token: access, refresh_token: refresh } = tokens;
	if (access === refresh) throw new Error();
	if (!isOpaque(access)) {
		const id = extractImageAccountId(access, expected);
		if (id === refresh) throw new Error();
		checkIdentity(tokens, id);
		return id;
	}

	const headers = { accept: "application/json", Authorization: `Bearer ${access}` };
	const inventory = await oauthJson("https://chatgpt.com/backend-api/wham/accounts/check", { method: "GET", headers }, deadline);
	// An unreadable or partial inventory proves nothing about the account.
	if (!Array.isArray(inventory?.accounts) || !inventory.accounts.length
		|| inventory.accounts.some((entry: unknown) => entry === null || typeof entry !== "object")
		|| (inventory.inventory_complete != null && inventory.inventory_complete !== true)) throw new Error();
	const usable = (inventory.accounts as InventoryEntry[]).filter(isUsable);
	// Zero or several candidates are inconclusive, not proof of another account.
	if (usable.length !== 1) throw new Error();
	const [entry] = usable;
	const accountId = extractImageAccountId(access, entry.id);
	if (accountId === refresh || inventory.default_account_id !== accountId || (expected !== undefined && expected !== accountId)) throw new AccountMismatchError();
	checkIdentity(tokens, accountId);
	checkIdentity(inventory, accountId);
	checkIdentity(entry, accountId);
	// NO_CONSTRAINT means retain the original host. Never follow a server-supplied URL.
	const origin = entry.workspace_backend_origin;
	if ((entry.is_fedramp_compliant_workspace ?? false) !== false
		|| (origin != null && !["NO_CONSTRAINT", "https://chatgpt.com", "https://chatgpt.com/"].includes(origin as string))) throw new Error();
	// Scoped usage can echo the header. Check consistency, never use it to select a workspace.
	const usage = await oauthJson("https://chatgpt.com/backend-api/wham/usage", {
		method: "GET", headers: { ...headers, "chatgpt-account-id": accountId },
	}, deadline);
	if (typeof usage?.account_id !== "string" || !usage.account_id) throw new Error();
	checkIdentity(usage, accountId);
	return accountId;
}

async function requestTokens(body: URLSearchParams, signal?: AbortSignal, previous?: StoredCredentials): Promise<Credentials> {
	const deadline = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(TOKEN_TIMEOUT_MS)]);
	try {
		// Only explicit login may select a new account. Check before rotating the refresh token.
		const expected = previous ? storedAccountId(previous) : undefined;
		const data = await oauthJson(TOKEN_URL, {
			method: "POST", body,
			headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
		}, deadline);
		if (typeof data?.access_token !== "string" || !data.access_token
			|| typeof data.refresh_token !== "string" || !data.refresh_token
			|| typeof data.expires_in !== "number" || !Number.isFinite(data.expires_in) || data.expires_in <= 0) throw new Error();
		const expires = Date.now() + data.expires_in * 1000;
		if (!Number.isSafeInteger(expires)) throw new Error();
		const { access_token: access, refresh_token: refresh } = data;
		if (expected !== undefined) checkIdentity(data, expected);
		try {
			const accountId = await resolveTokenAccount(data, deadline, expected);
			return { access, refresh, expires, accountId };
		} catch (error) {
			if (!expected || error instanceof AccountMismatchError || !isOpaque(access)
				|| access === refresh || expected === refresh || expected === access) throw error;
			// OMP drops custom credential fields and passes raw access to tools. Mark it unusable
			// while preserving the rotated pair and original expiry for a discovery-only retry.
			return { access: `pending:${expires}:${access}`, refresh, expires: 0, accountId: expected };
		}
	} catch {
		// Never expose token responses, refresh tokens, codes, or fetch exceptions.
		if (signal?.aborted) throw new Error("Image OAuth was cancelled.");
		throw new Error(`Image OAuth token exchange failed. ${LOGIN_HINT}`);
	}
}

async function login(callbacks: LoginCallbacks): Promise<Credentials> {
	const deadline = AbortSignal.any([...(callbacks.signal ? [callbacks.signal] : []), AbortSignal.timeout(LOGIN_TIMEOUT_MS)]);
	let callback: Awaited<ReturnType<typeof startCallback>> | undefined;
	try {
		deadline.throwIfAborted();
		const state = randomBytes(32).toString("base64url");
		const verifier = randomBytes(32).toString("base64url");
		const challenge = createHash("sha256").update(verifier).digest("base64url");
		try {
			callback = await startCallback(state);
		} catch {
			callbacks.onProgress?.("The local callback port is unavailable. Paste the full redirect URL to finish image login.");
		}
		const url = new URL(AUTHORIZE_URL);
		url.search = new URLSearchParams({
			response_type: "code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
			scope: "openid profile email offline_access", state,
			code_challenge: challenge, code_challenge_method: "S256",
			id_token_add_organizations: "true", codex_cli_simplified_flow: "true",
			originator: "pi",
		}).toString();
		callbacks.onAuth({
			url: url.href,
			instructions: "Sign in with ChatGPT for image generation. This is separate from OMP's openai-codex chat login."
				+ (callback ? "" : " The local callback port is unavailable. Paste the full redirect URL into OMP to finish login."),
		});
		const manual = (callbacks.onManualCodeInput?.() ?? callbacks.onPrompt({
			message: callback ? "Complete image login in your browser, or paste the full redirect URL:"
				: "The local callback port is unavailable. Paste the full redirect URL:",
			placeholder: REDIRECT_URI,
		})).then(input => parseImageOAuthCallback(input, state));
		void manual.catch(() => undefined);
		const code = await abortable(callback ? Promise.race([callback.code, manual]) : manual, deadline);
		return await requestTokens(new URLSearchParams({
			grant_type: "authorization_code", client_id: CLIENT_ID, redirect_uri: REDIRECT_URI,
			code, code_verifier: verifier,
		}), deadline);
	} catch (error) {
		if (deadline.aborted) throw new Error("Image OAuth login was cancelled or timed out.");
		throw error;
	} finally {
		callback?.server.close();
		callback?.server.closeAllConnections();
	}
}

// Authentication-only provider: no chat models or model-picker entries.
export const imageAuthProvider: ProviderConfig = {
	oauth: {
		name: "Codex Images (ChatGPT subscription)",
		login,
		async refreshToken(credentials) {
			if (typeof credentials.refresh !== "string" || !credentials.refresh || credentials.refresh.length > MAX_TOKEN_RESPONSE_BYTES) {
				throw new Error(`Missing image OAuth refresh token. ${LOGIN_HINT}`);
			}
			const pending = /^pending:(\d+):(.+)$/.exec(credentials.access);
			if (pending) {
				const [, expiry, access] = pending;
				if (!isOpaque(access) || !Number.isSafeInteger(Number(expiry))) throw new Error(LOGIN_HINT);
				const previous = { ...credentials, access };
				const accountId = storedAccountId(previous);
				if (Number(expiry) > Date.now() + 5 * 60_000) {
					try {
						await resolveTokenAccount({ access_token: access, refresh_token: credentials.refresh }, AbortSignal.timeout(TOKEN_TIMEOUT_MS), accountId);
						return { ...previous, expires: Number(expiry) };
					} catch (error) {
						if (error instanceof AccountMismatchError) throw new Error(`Image OAuth account changed. ${LOGIN_HINT}`);
						if (!(error instanceof MetadataStatusError && error.status === 401)) return credentials;
					}
				}
				credentials = previous;
			}
			return requestTokens(new URLSearchParams({
				grant_type: "refresh_token", client_id: CLIENT_ID, refresh_token: credentials.refresh,
			}), undefined, credentials);
		},
		getApiKey(credentials) {
			// Throwing before OMP persists a refresh would discard the only valid refresh token.
			if (credentials.access?.startsWith("pending:")) return "";
			storedAccountId(credentials);
			return credentials.access;
		},
	},
};
