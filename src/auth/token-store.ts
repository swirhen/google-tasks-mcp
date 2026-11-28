import { getKv, type Kv } from "../utils/kv.ts";
import { encrypt, decrypt } from "../utils/encryption.ts";

export interface TokenData {
  googleAccessToken: string;
  googleRefreshToken: string;
  expiresAt: number;
}

interface EncryptedTokenData {
  encryptedAccessToken: string;
  encryptedRefreshToken: string;
  expiresAt: number;
  persistent?: boolean;
}

export interface UrlTokenInfo {
  id: string;
  name: string;
  token: string;
  createdAt: string;
  updatedAt: string;
}

interface EncryptedUrlTokenMeta {
  id: string;
  name: string;
  encryptedToken: string;
  createdAt: string;
  updatedAt: string;
}

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

class TokenStore {
  private kv: Kv | null = null;

  async init() {
    this.kv = await getKv();
  }

  async storeTokens(
    mcpToken: string,
    tokenData: TokenData,
    options?: { persistent?: boolean }
  ): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    const persistent = options?.persistent === true;

    const encryptedData: EncryptedTokenData = {
      encryptedAccessToken: encrypt(tokenData.googleAccessToken),
      encryptedRefreshToken: encrypt(tokenData.googleRefreshToken),
      expiresAt: tokenData.expiresAt,
      ...(persistent ? { persistent: true } : {}),
    };

    if (persistent) {
      await this.kv.set(["tokens", mcpToken], encryptedData);
    } else {
      await this.kv.set(["tokens", mcpToken], encryptedData, { expireIn: TOKEN_TTL_MS });
    }
  }

  async getTokens(mcpToken: string): Promise<TokenData | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<EncryptedTokenData>(["tokens", mcpToken]);

    if (!result.value) {
      return null;
    }

    return {
      googleAccessToken: decrypt(result.value.encryptedAccessToken),
      googleRefreshToken: decrypt(result.value.encryptedRefreshToken),
      expiresAt: result.value.expiresAt,
    };
  }

  async isValid(mcpToken: string): Promise<boolean> {
    const data = await this.getTokens(mcpToken);
    return data !== null;
  }

  async updateTokens(mcpToken: string, updates: Partial<TokenData>): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<EncryptedTokenData>(["tokens", mcpToken]);
    if (!result.value) throw new Error("Token not found");

    const persistent = result.value.persistent === true;
    const existing: TokenData = {
      googleAccessToken: decrypt(result.value.encryptedAccessToken),
      googleRefreshToken: decrypt(result.value.encryptedRefreshToken),
      expiresAt: result.value.expiresAt,
    };

    const updatedData: TokenData = {
      ...existing,
      ...updates,
    };

    const encryptedData: EncryptedTokenData = {
      encryptedAccessToken: encrypt(updatedData.googleAccessToken),
      encryptedRefreshToken: encrypt(updatedData.googleRefreshToken),
      expiresAt: updatedData.expiresAt,
      ...(persistent ? { persistent: true } : {}),
    };

    if (persistent) {
      await this.kv.set(["tokens", mcpToken], encryptedData);
    } else {
      await this.kv.set(["tokens", mcpToken], encryptedData, { expireIn: TOKEN_TTL_MS });
    }
  }

  async deleteToken(mcpToken: string): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.delete(["tokens", mcpToken]);
  }

  // MCP の refresh_token。使うたびに作り直す（ローテーション）ので、期限は最後の更新から数える
  async storeRefreshToken(refreshToken: string, data: RefreshTokenData): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    const encryptedData: EncryptedRefreshTokenData = {
      mcpToken: data.mcpToken,
      clientId: data.clientId,
      encryptedGoogleRefreshToken: encrypt(data.googleRefreshToken),
    };
    await this.kv.set(["refresh_tokens", refreshToken], encryptedData, { expireIn: REFRESH_TOKEN_TTL_MS });
  }

  async getRefreshToken(refreshToken: string): Promise<RefreshTokenData | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<EncryptedRefreshTokenData>(["refresh_tokens", refreshToken]);

    if (!result.value) {
      return null;
    }

    return {
      mcpToken: result.value.mcpToken,
      clientId: result.value.clientId,
      googleRefreshToken: decrypt(result.value.encryptedGoogleRefreshToken),
    };
  }

  async deleteRefreshToken(refreshToken: string): Promise<void> {
    if (!this.kv) throw new Error("KV not initialized");
    await this.kv.delete(["refresh_tokens", refreshToken]);
  }

  // 管理画面から発行する無期限の URL トークン
  async createUrlToken(id: string, name: string, token: string, tokenData: TokenData): Promise<UrlTokenInfo> {
    if (!this.kv) throw new Error("KV not initialized");
    const now = new Date().toISOString();
    const meta: EncryptedUrlTokenMeta = {
      id,
      name,
      encryptedToken: encrypt(token),
      createdAt: now,
      updatedAt: now,
    };
    await this.storeTokens(token, tokenData, { persistent: true });
    await this.kv.set(["url_tokens", id], meta);
    return { id, name, token, createdAt: now, updatedAt: now };
  }

  async getUrlToken(id: string): Promise<UrlTokenInfo | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const result = await this.kv.get<EncryptedUrlTokenMeta>(["url_tokens", id]);
    if (!result.value) return null;
    return {
      id: result.value.id,
      name: result.value.name,
      token: decrypt(result.value.encryptedToken),
      createdAt: result.value.createdAt,
      updatedAt: result.value.updatedAt,
    };
  }

  async listUrlTokens(): Promise<UrlTokenInfo[]> {
    if (!this.kv) throw new Error("KV not initialized");
    const items: UrlTokenInfo[] = [];
    for await (const entry of this.kv.list<EncryptedUrlTokenMeta>({ prefix: ["url_tokens"] })) {
      items.push({
        id: entry.value.id,
        name: entry.value.name,
        token: decrypt(entry.value.encryptedToken),
        createdAt: entry.value.createdAt,
        updatedAt: entry.value.updatedAt,
      });
    }
    return items.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async regenerateUrlToken(id: string, newToken: string): Promise<UrlTokenInfo | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const existing = await this.getUrlToken(id);
    if (!existing) return null;

    const googleTokens = await this.getTokens(existing.token);
    if (!googleTokens) {
      throw new Error("Associated Google tokens not found");
    }

    const now = new Date().toISOString();
    await this.storeTokens(newToken, googleTokens, { persistent: true });
    await this.kv.set(["url_tokens", id], {
      id: existing.id,
      name: existing.name,
      encryptedToken: encrypt(newToken),
      createdAt: existing.createdAt,
      updatedAt: now,
    } satisfies EncryptedUrlTokenMeta);
    await this.deleteToken(existing.token);

    return {
      id: existing.id,
      name: existing.name,
      token: newToken,
      createdAt: existing.createdAt,
      updatedAt: now,
    };
  }

  async updateUrlTokenGoogleAuth(id: string, tokenData: TokenData): Promise<UrlTokenInfo | null> {
    if (!this.kv) throw new Error("KV not initialized");
    const existing = await this.getUrlToken(id);
    if (!existing) return null;

    const now = new Date().toISOString();
    await this.storeTokens(existing.token, tokenData, { persistent: true });
    await this.kv.set(["url_tokens", id], {
      id: existing.id,
      name: existing.name,
      encryptedToken: encrypt(existing.token),
      createdAt: existing.createdAt,
      updatedAt: now,
    } satisfies EncryptedUrlTokenMeta);

    return { ...existing, updatedAt: now };
  }

  async deleteUrlToken(id: string): Promise<boolean> {
    if (!this.kv) throw new Error("KV not initialized");
    const existing = await this.getUrlToken(id);
    if (!existing) return false;
    await this.deleteToken(existing.token);
    await this.kv.delete(["url_tokens", id]);
    return true;
  }
}

export const REFRESH_TOKEN_TTL_MS = 180 * 24 * 60 * 60 * 1000; // 180 days

export interface RefreshTokenData {
  // この refresh_token と対になっているアクセストークン（更新時に古い方を消すため）
  mcpToken: string;
  clientId?: string;
  googleRefreshToken: string;
}

interface EncryptedRefreshTokenData {
  mcpToken: string;
  clientId?: string;
  encryptedGoogleRefreshToken: string;
}

export const tokenStore = new TokenStore();
