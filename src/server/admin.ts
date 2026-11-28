import { readFile } from "node:fs/promises";
import { Hono, type Context, type Next } from "hono";
import { authenticateAdmin } from "./middleware.ts";
import { rateLimit } from "./rate-limiter.ts";
import { tokenStore } from "../auth/token-store.ts";
import { generateUrlToken, startAdminGoogleAuth, type OAuthConfig } from "../auth/oauth.ts";
import { getPublicBaseUrl } from "../config.ts";
import { createLogger } from "../utils/logger.ts";

const logger = createLogger({ component: "admin" });

// Basic 認証に対するクロスサイトからの単純リクエスト CSRF を防ぐ
async function requireFetchHeader(c: Context, next: Next) {
  if (c.req.header("X-Requested-With") !== "fetch") {
    return c.json({ error: "forbidden", error_description: "Missing X-Requested-With header" }, 403);
  }
  await next();
}

export function createAdminRouter(oauthConfig: OAuthConfig) {
  const admin = new Hono();

  admin.use("*", rateLimit({ maxRequests: 120, windowMs: 3600000 }));
  admin.use("*", authenticateAdmin);

  admin.get("/", async (c) => {
    try {
      const html = await readFile("./public/admin.html", "utf-8");
      c.header(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'"
      );
      c.header("Cache-Control", "no-store");
      return c.html(html);
    } catch (error) {
      logger.error("Failed to load admin.html", { error: String(error) });
      return c.text("Admin UI not found", 500);
    }
  });

  // 新規作成（?name=...）または既存トークンの Google 再連携（?id=...）
  admin.get("/connect", async (c) => {
    const id = c.req.query("id");
    if (id) {
      const existing = await tokenStore.getUrlToken(id);
      if (!existing) {
        const adminUrl = `${getPublicBaseUrl(c.req.url)}/admin/`;
        return c.redirect(`${adminUrl}?error=token_not_found`);
      }
      const authUrl = await startAdminGoogleAuth(oauthConfig, {
        name: existing.name,
        targetId: existing.id,
      });
      return c.redirect(authUrl);
    }

    const rawName = c.req.query("name") || "default";
    const name = rawName.trim().slice(0, 64) || "default";
    const authUrl = await startAdminGoogleAuth(oauthConfig, { name });
    return c.redirect(authUrl);
  });

  admin.get("/api/tokens", async (c) => {
    const baseUrl = getPublicBaseUrl(c.req.url);
    const items = await tokenStore.listUrlTokens();
    c.header("Cache-Control", "no-store");
    return c.json({
      mcp_base_url: `${baseUrl}/mcp`,
      tokens: items.map((item) => ({
        id: item.id,
        name: item.name,
        url: `${baseUrl}/mcp/${item.token}`,
        created_at: item.createdAt,
        updated_at: item.updatedAt,
      })),
    });
  });

  admin.post("/api/tokens/:id/regenerate", requireFetchHeader, async (c) => {
    const id = c.req.param("id");
    if (!id) return c.json({ error: "not_found" }, 404);
    try {
      const updated = await tokenStore.regenerateUrlToken(id, generateUrlToken());
      if (!updated) {
        return c.json({ error: "not_found" }, 404);
      }
      const baseUrl = getPublicBaseUrl(c.req.url);
      logger.info("Admin URL token regenerated");
      c.header("Cache-Control", "no-store");
      return c.json({
        id: updated.id,
        name: updated.name,
        url: `${baseUrl}/mcp/${updated.token}`,
        created_at: updated.createdAt,
        updated_at: updated.updatedAt,
      });
    } catch (error) {
      logger.error("Failed to regenerate URL token", { error: String(error) });
      return c.json({ error: "regenerate_failed", error_description: "Google tokens not found; reconnect Google" }, 409);
    }
  });

  admin.delete("/api/tokens/:id", requireFetchHeader, async (c) => {
    const id = c.req.param("id");
    if (!id) return c.json({ error: "not_found" }, 404);
    const deleted = await tokenStore.deleteUrlToken(id);
    if (!deleted) {
      return c.json({ error: "not_found" }, 404);
    }
    logger.info("Admin URL token deleted");
    return c.json({ ok: true });
  });

  return admin;
}
