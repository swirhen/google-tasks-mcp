import { getKv, type Kv } from "../utils/kv.ts";
import { Context, Next } from "hono";

let kv: Kv | null = null;

export async function initRateLimiter() {
  kv = await getKv();
}

interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

// 回数制限に使うクライアントのアドレス。X-Forwarded-For の左側はクライアントが自由に書けるので、
// 手前のリバースプロキシ（Apache）が付け足した右端の値を使う。プロキシを通らない直のアクセスでは
// X-Forwarded-For 自体がクライアントの書いた値になるが、待ち受けは 127.0.0.1 なので外からは来ない
export function clientIp(headers: Headers): string {
  const entries = (headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length > 0) return entries[entries.length - 1];
  return headers.get("x-real-ip") || "unknown";
}

export function rateLimit(config: RateLimitConfig) {
  return async (c: Context, next: Next) => {
    if (!kv) {
      await next();
      return;
    }

    const ip = clientIp(c.req.raw.headers);
    const key = ["rate_limit", c.req.path, ip];

    const now = Date.now();

    const entry = await kv.get<{ count: number; resetAt: number }>(key);

    if (entry.value) {
      if (entry.value.resetAt > now) {
        if (entry.value.count >= config.maxRequests) {
          return c.json(
            {
              error: "rate_limit_exceeded",
              error_description: "Too many requests. Please try again later.",
            },
            429
          );
        }

        await kv.set(
          key,
          {
            count: entry.value.count + 1,
            resetAt: entry.value.resetAt,
          },
          { expireIn: config.windowMs }
        );
      } else {
        await kv.set(
          key,
          {
            count: 1,
            resetAt: now + config.windowMs,
          },
          { expireIn: config.windowMs }
        );
      }
    } else {
      await kv.set(
        key,
        {
          count: 1,
          resetAt: now + config.windowMs,
        },
        { expireIn: config.windowMs }
      );
    }

    await next();
  };
}
