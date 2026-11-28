import { Buffer } from "node:buffer";
import crypto from "node:crypto";
import process from "node:process";
import { Context, Next } from "hono";
import { tokenStore } from "../auth/token-store.ts";
import { createLogger } from "../utils/logger.ts";
import { getPublicBaseUrl } from "../config.ts";

const logger = createLogger({ component: "middleware" });

// 401 には認可情報の場所を添える（MCP クライアントはここから OAuth を始める）
function setAuthenticateHeader(c: Context) {
  const baseUrl = getPublicBaseUrl(c.req.url);
  c.header("WWW-Authenticate", `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`);
}

export async function authenticateBearer(c: Context, next: Next) {
  const authHeader = c.req.header("Authorization");

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    logger.warn("Authentication failed: missing or invalid Authorization header");
    setAuthenticateHeader(c);
    return c.json(
      {
        error: "unauthorized",
        error_description: "Missing or invalid Authorization header",
      },
      401
    );
  }

  const token = authHeader.substring(7);

  const isValid = await tokenStore.isValid(token);
  if (!isValid) {
    logger.warn("Authentication failed: invalid or expired token");
    setAuthenticateHeader(c);
    return c.json(
      {
        error: "unauthorized",
        error_description: "Invalid or expired access token",
      },
      401
    );
  }

  c.set("mcpToken", token);

  await next();
}

// URL パス（/mcp/:token）で渡されたトークンを検証する。OAuth を誘発しないよう WWW-Authenticate は付けない
export async function authenticatePathToken(c: Context, next: Next) {
  const token = c.req.param("token");

  if (!token) {
    logger.warn("Path token authentication failed: missing token");
    return c.json(
      {
        error: "unauthorized",
        error_description: "Missing access token",
      },
      401
    );
  }

  const isValid = await tokenStore.isValid(token);
  if (!isValid) {
    logger.warn("Path token authentication failed: invalid or expired token");
    return c.json(
      {
        error: "unauthorized",
        error_description: "Invalid or expired access token",
      },
      401
    );
  }

  c.set("mcpToken", token);

  await next();
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) {
    // 長さ違いでも比較時間を揃える
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

// 管理画面用の Basic 認証。環境変数が未設定なら安全側に倒して利用不可にする
export async function authenticateAdmin(c: Context, next: Next) {
  const expectedUser = process.env.ADMIN_USERNAME;
  const expectedPass = process.env.ADMIN_PASSWORD;

  if (!expectedUser || !expectedPass) {
    return c.json(
      {
        error: "admin_not_configured",
        error_description: "ADMIN_USERNAME and ADMIN_PASSWORD must be configured to use the admin UI",
      },
      503
    );
  }

  const authHeader = c.req.header("Authorization");
  if (authHeader && authHeader.startsWith("Basic ")) {
    const decoded = Buffer.from(authHeader.substring(6), "base64").toString("utf-8");
    const sep = decoded.indexOf(":");
    if (sep !== -1) {
      const user = decoded.slice(0, sep);
      const pass = decoded.slice(sep + 1);
      const userOk = timingSafeStringEqual(user, expectedUser);
      const passOk = timingSafeStringEqual(pass, expectedPass);
      if (userOk && passOk) {
        await next();
        return;
      }
    }
  }

  logger.warn("Admin authentication failed");
  c.header("WWW-Authenticate", 'Basic realm="Google Tasks MCP Admin"');
  return c.text("Unauthorized", 401);
}
