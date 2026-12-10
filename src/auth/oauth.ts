import { Buffer } from "node:buffer";
import { Hono, type Context } from "hono";
import { tokenStore, type TokenData } from "./token-store.ts";
import crypto from "node:crypto";
import { getKv, type Kv } from "../utils/kv.ts";
import { createLogger } from "../utils/logger.ts";
import { rateLimit } from "../server/rate-limiter.ts";
import { getPublicBaseUrl, isAllowedRedirectUri } from "../config.ts";

const logger = createLogger({ component: "oauth" });

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface OAuthSession {
  state: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  redirectUri: string;
  clientId?: string;
  mode?: "admin_url_token";
  tokenName?: string;
  targetId?: string;
}

interface AuthCode {
  googleCode: string;
  clientId?: string;
  redirectUri: string;
  codeChallenge?: string;
}

interface RegisteredClient {
  clientId: string;
  clientSecret?: string;
  redirectUris: string[];
}

class OAuthStore {
  private kv: Kv | null = null;

  async init() {
    this.kv = await getKv();
  }

  async storeSession(sessionId: string, session: OAuthSession): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.set(["oauth_sessions", sessionId], session, { expireIn: 600000 });
  }

  async getSession(sessionId: string): Promise<OAuthSession | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<OAuthSession>(["oauth_sessions", sessionId]);
    return result.value;
  }

  async deleteSession(sessionId: string): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.delete(["oauth_sessions", sessionId]);
  }

  async storeAuthCode(code: string, data: AuthCode): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.set(["auth_codes", code], data, { expireIn: 600000 });
  }

  async getAuthCode(code: string): Promise<AuthCode | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<AuthCode>(["auth_codes", code]);
    return result.value;
  }

  async deleteAuthCode(code: string): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.delete(["auth_codes", code]);
  }

  async registerClient(clientId: string, client: RegisteredClient): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.set(["clients", clientId], client);
  }

  async getClient(clientId: string): Promise<RegisteredClient | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<RegisteredClient>(["clients", clientId]);
    return result.value;
  }
}

const oauthStore = new OAuthStore();

function base64URLEncode(str: Buffer): string {
  return str.toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

function sha256(buffer: string): Buffer {
  return crypto.createHash('sha256').update(buffer).digest();
}

// 許可リストに足す URI を調べられるよう、弾いた redirect_uri はクエリを除いてログに出す
function describeRedirectUri(uri: unknown): string {
  if (typeof uri !== "string") return String(typeof uri);
  try {
    const url = new URL(uri);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "(invalid URL)";
  }
}

export async function initOAuthStore() {
  await oauthStore.init();
}

export function generateUrlToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

function buildGoogleAuthUrl(config: OAuthConfig, internalState: string): string {
  const googleAuthUrl = new URL(GOOGLE_AUTH_URL);
  googleAuthUrl.searchParams.append("response_type", "code");
  googleAuthUrl.searchParams.append("client_id", config.clientId);
  googleAuthUrl.searchParams.append("redirect_uri", config.redirectUri);
  googleAuthUrl.searchParams.append("scope", "https://www.googleapis.com/auth/tasks");
  googleAuthUrl.searchParams.append("state", internalState);
  googleAuthUrl.searchParams.append("access_type", "offline");
  googleAuthUrl.searchParams.append("prompt", "consent");
  return googleAuthUrl.toString();
}

// 管理画面から URL トークン発行・再連携のために Google OAuth を開始する
export async function startAdminGoogleAuth(
  config: OAuthConfig,
  options: { name: string; targetId?: string }
): Promise<string> {
  const internalState = crypto.randomUUID();
  await oauthStore.storeSession(internalState, {
    state: internalState,
    redirectUri: config.redirectUri,
    mode: "admin_url_token",
    tokenName: options.name,
    targetId: options.targetId,
  });
  return buildGoogleAuthUrl(config, internalState);
}

export function createOAuthRouter(config: OAuthConfig) {
  const oauth = new Hono();

  oauth.post(
    "/register",
    rateLimit({ maxRequests: 30, windowMs: 3600000 }),
    async (c) => {
      const body = await c.req.json();
      const clientId = crypto.randomUUID();

      const requestedUris: unknown[] = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (requestedUris.length === 0) {
        logger.warn("OAuth client registration rejected: redirect_uris missing");
        return c.json({ error: "invalid_client_metadata", error_description: "redirect_uris must be a non-empty array" }, 400);
      }
      if (!requestedUris.every((u) => typeof u === "string" && isAllowedRedirectUri(u))) {
        logger.warn("OAuth client registration rejected: redirect_uri not allowed", {
          redirectUris: requestedUris.map(describeRedirectUri),
        });
        return c.json({ error: "invalid_redirect_uri" }, 400);
      }

      await oauthStore.registerClient(clientId, {
        clientId,
        redirectUris: requestedUris as string[],
      });

      logger.info("OAuth client registered");

      return c.json({
        client_id: clientId,
        redirect_uris: requestedUris,
      });
    }
  );

  oauth.get(
    "/authorize",
    rateLimit({ maxRequests: 60, windowMs: 3600000 }),
    async (c) => {
    const responseType = c.req.query("response_type");
    const clientId = c.req.query("client_id");
    const redirectUri = c.req.query("redirect_uri");
    const state = c.req.query("state");
    const codeChallenge = c.req.query("code_challenge");
    const codeChallengeMethod = c.req.query("code_challenge_method");

    if (responseType !== "code") {
      logger.warn("OAuth authorization failed: unsupported response type");
      return c.json({ error: "unsupported_response_type" }, 400);
    }

    if (!redirectUri) {
      logger.warn("OAuth authorization failed: missing redirect_uri");
      return c.json({ error: "invalid_request", error_description: "redirect_uri is required" }, 400);
    }

    // 任意の redirect_uri を受け付けると、罠のリンク経由で認可コードを第三者に渡してしまうため許可リストで絞る
    if (!isAllowedRedirectUri(redirectUri)) {
      logger.warn("OAuth authorization failed: redirect_uri not allowed", {
        redirectUri: describeRedirectUri(redirectUri),
      });
      return c.json({ error: "invalid_request", error_description: "redirect_uri is not allowed" }, 400);
    }

    // 登録のないクライアントや、登録していない redirect_uri へは認可コードを返さない
    const client = clientId ? await oauthStore.getClient(clientId) : null;
    if (!client) {
      logger.warn("OAuth authorization failed: unknown client_id", {
        redirectUri: describeRedirectUri(redirectUri),
      });
      return c.json({ error: "invalid_client", error_description: "Unknown client_id" }, 400);
    }

    if (!Array.isArray(client.redirectUris) || !client.redirectUris.includes(redirectUri)) {
      logger.warn("OAuth authorization failed: redirect_uri not registered for client", {
        redirectUri: describeRedirectUri(redirectUri),
      });
      return c.json({ error: "invalid_request", error_description: "redirect_uri is not registered for this client" }, 400);
    }

    // PKCE は必須（OAuth 2.1・MCP の認可仕様）。S256 だけを受け付ける
    if (!codeChallenge || codeChallengeMethod !== "S256") {
      logger.warn("OAuth authorization failed: PKCE S256 required", {
        redirectUri: describeRedirectUri(redirectUri),
        codeChallengeMethod: codeChallengeMethod || "(none)",
      });
      return c.json({ error: "invalid_request", error_description: "code_challenge with code_challenge_method=S256 is required" }, 400);
    }

    if (!state) {
      logger.warn("OAuth authorization failed: missing state parameter");
      return c.json({ error: "invalid_request", error_description: "state parameter is required for CSRF protection" }, 400);
    }

    logger.info("Starting OAuth authorization flow");

    const internalState = crypto.randomUUID();

    await oauthStore.storeSession(internalState, {
      state,
      codeChallenge,
      codeChallengeMethod,
      redirectUri,
      clientId,
    });

    return c.redirect(buildGoogleAuthUrl(config, internalState));
    }
  );

  oauth.get("/callback", async (c) => {
    const code = c.req.query("code");
    const internalState = c.req.query("state");
    const oauthError = c.req.query("error");

    if (!internalState) {
      logger.warn("OAuth callback failed: missing state");
      return c.json({ error: "invalid_request" }, 400);
    }

    const session = await oauthStore.getSession(internalState);
    if (!session) {
      logger.warn("OAuth callback failed: invalid or expired state");
      return c.json({ error: "invalid_state" }, 400);
    }

    if (session.mode === "admin_url_token") {
      await oauthStore.deleteSession(internalState);
      const adminUrl = `${getPublicBaseUrl(c.req.url)}/admin/`;

      if (oauthError || !code) {
        logger.warn("Admin Google OAuth callback failed", { error: oauthError || "missing_code" });
        return c.redirect(`${adminUrl}?error=${encodeURIComponent(oauthError || "missing_code")}`);
      }

      try {
        const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            code,
            client_id: config.clientId,
            client_secret: config.clientSecret,
            redirect_uri: config.redirectUri,
            grant_type: "authorization_code",
          }),
        });
        const tokenData = await tokenResponse.json();
        if (!tokenResponse.ok || !tokenData.access_token || !tokenData.refresh_token) {
          logger.error("Admin Google token exchange failed", { status: tokenResponse.status });
          return c.redirect(`${adminUrl}?error=token_exchange_failed`);
        }

        const googleTokens: TokenData = {
          googleAccessToken: tokenData.access_token,
          googleRefreshToken: tokenData.refresh_token,
          expiresAt: Date.now() + (tokenData.expires_in || 3600) * 1000,
        };

        if (session.targetId) {
          const updated = await tokenStore.updateUrlTokenGoogleAuth(session.targetId, googleTokens);
          if (!updated) {
            return c.redirect(`${adminUrl}?error=token_not_found`);
          }
          logger.info("Admin URL token Google auth updated");
          return c.redirect(`${adminUrl}?status=reconnected`);
        }

        const id = crypto.randomUUID();
        const token = generateUrlToken();
        const name = (session.tokenName || "default").trim().slice(0, 64) || "default";
        await tokenStore.createUrlToken(id, name, token, googleTokens);
        logger.info("Admin URL token created");
        return c.redirect(`${adminUrl}?status=created`);
      } catch (error) {
        logger.error("Admin Google token exchange error", { error: String(error) });
        return c.redirect(`${adminUrl}?error=server_error`);
      }
    }

    if (!code) {
      logger.warn("OAuth callback failed: missing code");
      return c.json({ error: "invalid_request" }, 400);
    }

    logger.info("Processing OAuth callback from Google");

    const authCode = crypto.randomUUID();

    await oauthStore.storeAuthCode(authCode, {
      googleCode: code,
      clientId: session.clientId,
      redirectUri: session.redirectUri,
      codeChallenge: session.codeChallenge,
    });

    await oauthStore.deleteSession(internalState);

    const redirectUrl = new URL(session.redirectUri);
    redirectUrl.searchParams.append("code", authCode);
    redirectUrl.searchParams.append("state", session.state);

    return c.redirect(redirectUrl.toString());
  });

  oauth.post(
    "/token",
    rateLimit({ maxRequests: 100, windowMs: 3600000 }),
    async (c) => {
    const body = await c.req.parseBody();
    const grantType = body.grant_type;
    const code = body.code as string;
    const codeVerifier = body.code_verifier as string;
    const redirectUri = body.redirect_uri as string;

    if (grantType === "refresh_token") {
      return await handleRefreshTokenGrant(c, body.refresh_token as string, body.client_id as string | undefined, config);
    }

    if (grantType !== "authorization_code") {
      logger.warn("Token exchange failed: unsupported grant type");
      return c.json({ error: "unsupported_grant_type" }, 400);
    }

    const authCodeData = await oauthStore.getAuthCode(code);
    if (!authCodeData) {
      logger.warn("Token exchange failed: invalid authorization code");
      return c.json({ error: "invalid_grant" }, 400);
    }

    logger.info("Processing token exchange request");

    if (redirectUri !== authCodeData.redirectUri) {
      logger.warn("Token exchange failed: redirect_uri mismatch");
      return c.json({ error: "invalid_grant", error_description: "redirect_uri does not match authorization request" }, 400);
    }

    const clientId = typeof body.client_id === "string" ? body.client_id : "";
    if (!authCodeData.clientId || clientId !== authCodeData.clientId) {
      logger.warn("Token exchange failed: client_id mismatch");
      return c.json({ error: "invalid_grant", error_description: "client_id does not match authorization request" }, 400);
    }

    // /authorize で code_challenge を必須にしたので、ここでも必ず確かめる
    if (!authCodeData.codeChallenge) {
      logger.warn("PKCE validation failed: authorization code has no code_challenge");
      return c.json({ error: "invalid_grant", error_description: "authorization request did not use PKCE" }, 400);
    }

    if (typeof codeVerifier !== "string" || !codeVerifier) {
      logger.warn("PKCE validation failed: missing code_verifier");
      return c.json({ error: "invalid_request", error_description: "code_verifier required" }, 400);
    }

    const hash = base64URLEncode(sha256(codeVerifier));
    if (hash !== authCodeData.codeChallenge) {
      logger.warn("PKCE validation failed: invalid code_verifier");
      return c.json({ error: "invalid_grant", error_description: "invalid code_verifier" }, 400);
    }

    try {
      const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          code: authCodeData.googleCode,
          client_id: config.clientId,
          client_secret: config.clientSecret,
          redirect_uri: config.redirectUri,
          grant_type: "authorization_code",
        }),
      });

      const tokenData = await tokenResponse.json();

      if (!tokenResponse.ok) {
        logger.error("Google token exchange failed", { status: tokenResponse.status });
        return c.json({ error: "server_error", error_description: "Failed to exchange Google token" }, 500);
      }

      await oauthStore.deleteAuthCode(code);

      const tokens = await issueMcpTokens({
        googleAccessToken: tokenData.access_token,
        googleRefreshToken: tokenData.refresh_token,
        expiresAt: Date.now() + tokenData.expires_in * 1000,
      }, authCodeData.clientId);

      logger.info("Token exchange completed successfully");

      return c.json(tokens);
    } catch (error) {
      logger.error("Token exchange error", { error: String(error) });
      return c.json({ error: "server_error", error_description: "Failed to exchange authorization code" }, 500);
    }
    }
  );

  return oauth;
}

const MCP_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;

// アクセストークンと refresh_token を対で発行する
async function issueMcpTokens(googleTokens: TokenData, clientId?: string) {
  const mcpToken = crypto.randomUUID();
  const refreshToken = crypto.randomUUID();

  await tokenStore.storeTokens(mcpToken, googleTokens);
  await tokenStore.storeRefreshToken(refreshToken, {
    mcpToken,
    clientId,
    googleRefreshToken: googleTokens.googleRefreshToken,
  });

  return {
    access_token: mcpToken,
    token_type: "Bearer",
    expires_in: MCP_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
  };
}

async function handleRefreshTokenGrant(
  c: Context,
  refreshToken: string | undefined,
  clientId: string | undefined,
  config: OAuthConfig,
) {
  if (!refreshToken) {
    logger.warn("Token refresh failed: missing refresh_token");
    return c.json({ error: "invalid_request", error_description: "refresh_token is required" }, 400);
  }

  const stored = await tokenStore.getRefreshToken(refreshToken);
  if (!stored) {
    logger.warn("Token refresh failed: invalid or expired refresh_token");
    return c.json({ error: "invalid_grant" }, 400);
  }

  if (clientId && stored.clientId && clientId !== stored.clientId) {
    logger.warn("Token refresh failed: client_id mismatch");
    return c.json({ error: "invalid_grant" }, 400);
  }

  logger.info("Processing MCP token refresh request");

  // 古いアクセストークンが残っていれば、そちらの Google refresh token の方が新しい
  const previous = await tokenStore.getTokens(stored.mcpToken);
  const googleRefreshToken = previous?.googleRefreshToken || stored.googleRefreshToken;

  try {
    // Google 側で接続が取り消されていないかも、ここで確かめる
    const refreshed = await refreshGoogleToken(googleRefreshToken, config);

    // ローテーション：古い refresh_token とアクセストークンは使えなくする
    await tokenStore.deleteRefreshToken(refreshToken);
    await tokenStore.deleteToken(stored.mcpToken);

    const tokens = await issueMcpTokens({
      googleAccessToken: refreshed.accessToken,
      googleRefreshToken: refreshed.refreshToken,
      expiresAt: Date.now() + refreshed.expiresIn * 1000,
    }, stored.clientId);

    logger.info("MCP token refresh completed successfully");

    return c.json(tokens);
  } catch (error) {
    logger.error("MCP token refresh error", { error: String(error) });
    return c.json({ error: "invalid_grant", error_description: "Google authorization is no longer valid" }, 400);
  }
}

export async function refreshGoogleToken(
  refreshToken: string,
  config: OAuthConfig
): Promise<{
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}> {
  logger.info("Refreshing Google access token");

  const tokenResponse = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      refresh_token: refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "refresh_token",
    }),
  });

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok) {
    logger.error("Google token refresh failed");
    throw new Error(`Failed to refresh Google token: ${tokenData.error}`);
  }

  logger.info("Token refresh completed successfully");

  return {
    accessToken: tokenData.access_token,
    refreshToken: tokenData.refresh_token || refreshToken,
    expiresIn: tokenData.expires_in,
  };
}
