import { readFile as readLiveState } from "node:fs/promises";
import { externalPlaylist } from "../lib/external-playlist.js";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { channelsTable, settingsTable, sessionsTable } from "@workspace/db";
import { eq, asc, ilike, or, sql, inArray } from "drizzle-orm";
import { cache, TTL } from "../lib/cache.js";
import { channelTracker, liveTracker } from "../lib/tracker.js";
import {
  CreateChannelBody,
  UpdateChannelBody,
  GetChannelParams,
  UpdateChannelParams,
  DeleteChannelParams,
  ListChannelsQueryParams,
  ImportChannelsBody,
} from "@workspace/api-zod";
import { requireAdminAuth, requireUserAuth, extractToken, getUserSession, getAdminSession } from "../lib/auth.js";
import type { InsertChannel } from "@workspace/db";
import { accessCodesTable } from "@workspace/db";

const PRIVATE_IP_PATTERNS = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^::1$/,
  /^fd[0-9a-f]{2}:/i,
  /^fc00:/i,
];

function isSafeRelayUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const hostname = parsed.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "0.0.0.0") return false;
  for (const pattern of PRIVATE_IP_PATTERNS) {
    if (pattern.test(hostname)) return false;
  }
  return true;
}

function detectStreamFormat(url: string): string {
  if (url.includes("youtube.com/") || url.includes("youtu.be/")) return "youtube";
  const clean = url.toLowerCase().split("?")[0].split("#")[0];
  if (clean.endsWith(".m3u8") || clean.includes("/hls/")) return "hls";
  if (clean.endsWith(".mpd") || clean.includes("/dash/")) return "dash";
  if (clean.endsWith(".flv")) return "flv";
  return "native";
}

// ---------------------------------------------------------------------------
// Segment cache: bounded in-memory store for HTTP-only .ts segments.
// Avoids proxying the same segment N times when N clients watch simultaneously.
// Max 200 entries × ~400 KB avg = ~80 MB peak, well within 4 GB VPS RAM.
// ---------------------------------------------------------------------------
interface SegmentEntry { data: Buffer; contentType: string; expiresAt: number; }
const segmentCache = new Map<string, SegmentEntry>();
const SEG_CACHE_MAX = 200;
const SEG_CACHE_TTL_MS = 30_000; // 30 seconds — HLS segments are immutable

// ---------------------------------------------------------------------------
// Deleted channel grace period: keep serving deleted channels for 10 minutes
// so viewers already watching aren't immediately cut off.
// ---------------------------------------------------------------------------
interface GraceEntry { channel: { id: number; name: string; logo: string | null; category: string | null; streamUrl: string; backupStreamUrl: string | null; order: number; createdAt: Date }; deletedAt: number; }
const deletedGrace = new Map<number, GraceEntry>();
const GRACE_MS = 10 * 60_000;
setInterval(() => {
  const now = Date.now();
  for (const [id, e] of deletedGrace.entries()) { if (now - e.deletedAt > GRACE_MS) deletedGrace.delete(id); }
}, 60_000);

function segCacheGet(key: string): SegmentEntry | undefined {
  const entry = segmentCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) { segmentCache.delete(key); return undefined; }
  return entry;
}

function segCacheSet(key: string, data: Buffer, contentType: string): void {
  // Evict oldest entries if at capacity
  if (segmentCache.size >= SEG_CACHE_MAX) {
    const firstKey = segmentCache.keys().next().value;
    if (firstKey !== undefined) segmentCache.delete(firstKey);
  }
  segmentCache.set(key, { data, contentType, expiresAt: Date.now() + SEG_CACHE_TTL_MS });
}

const segmentDownloads = new Map<string, Promise<SegmentEntry>>();

async function loadHttpSegment(url: string): Promise<SegmentEntry> {
  const key = `seg:${url}`;
  const cached = segCacheGet(key);
  if (cached) return cached;
  const pending = segmentDownloads.get(key);
  if (pending) return pending;
  const download = (async () => {
    const upstream = await fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; SuperTV/1.0)", Accept: "*/*" },
      signal: AbortSignal.timeout(12000),
    });
    if (!upstream.ok) throw new Error("Segment unavailable");
    const contentType = upstream.headers.get("content-type") || "video/MP2T";
    const limit = 16 * 1024 * 1024;
    if (/text\/html|application\/xhtml\+xml/i.test(contentType) ||
        Number(upstream.headers.get("content-length")) > limit) {
      await upstream.body?.cancel();
      throw new Error("Invalid media segment");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of upstream.body ?? []) {
      size += chunk.length;
      if (size > limit) throw new Error("Media segment too large");
      chunks.push(chunk);
    }
    const data = Buffer.concat(chunks, size);
    segCacheSet(key, data, contentType);
    return { data, contentType, expiresAt: Date.now() + SEG_CACHE_TTL_MS };
  })().finally(() => segmentDownloads.delete(key));
  segmentDownloads.set(key, download);
  return download;
}

function prefetchEspnSegments(text: string, source: URL) {
  const segments = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  for (const line of segments.slice(-3)) {
    if (segmentDownloads.size >= 4) break;
    let url: URL;
    try { url = new URL(line, source); } catch { continue; }
    if (url.origin === source.origin && url.protocol === "http:" && /\.ts$/i.test(url.pathname) && isSafeRelayUrl(url.href)) {
      void loadHttpSegment(url.href).catch(() => {});
    }
  }
}

// Cleanup stale entries every 60 s to avoid memory creep
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of segmentCache) {
    if (now > v.expiresAt) segmentCache.delete(k);
  }
}, 60_000);

// ---------------------------------------------------------------------------

async function checkHlsAuth(req: Request, res: Response): Promise<{ ok: boolean; token?: string }> {
  const token = (req.query.token as string) || extractToken(req);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return { ok: false }; }
  const userSession = await getUserSession(token);
  const adminSession = await getAdminSession(token);
  if (!userSession && !adminSession) { res.status(401).json({ error: "Unauthorized" }); return { ok: false }; }
  if (userSession) {
    const codeCacheKey = `auth:code:${userSession.codeId}`;
    let code = cache.get<{ isActive: boolean; expiresAt: Date | null } | null>(codeCacheKey);
    if (code === undefined) {
      const [row] = await db.select().from(accessCodesTable).where(eq(accessCodesTable.id, userSession.codeId)).limit(1);
      code = row ?? null;
      cache.set(codeCacheKey, code, 120_000);
    }
    if (!code || !code.isActive) { res.status(401).json({ error: "Code inactive" }); return { ok: false }; }
    if (code.expiresAt != null && code.expiresAt <= new Date()) { res.status(401).json({ error: "Code expired" }); return { ok: false }; }
  }
  return { ok: true, token };
}

const router = Router();

const URL_PROTOCOLS = ["http://", "https://", "rtmp://", "rtmps://", "rtsp://", "udp://", "rtp://", "vlc://"];

function looksLikeUrl(line: string): boolean {
  return URL_PROTOCOLS.some((p) => line.startsWith(p));
}

function parseM3U(content: string) {
  const cleaned = content.replace(/^\uFEFF/, "");
  const lines = cleaned.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const channels: { name: string; logo?: string; category?: string; streamUrl: string }[] = [];
  let currentName = "";
  let currentLogo = "";
  let currentCategory = "";
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("#EXTINF")) {
      const nameMatch = line.match(/,(.+)$/);
      const logoMatch = line.match(/tvg-logo="([^"]+)"/);
      const groupMatch = line.match(/group-title="([^"]+)"/);
      currentName = nameMatch ? nameMatch[1].trim() : "Canal";
      currentLogo = logoMatch ? logoMatch[1] : "";
      currentCategory = groupMatch ? groupMatch[1] : "";
    } else if (looksLikeUrl(line)) {
      if (!currentName) currentName = "Canal";
      const streamUrl = line.split(/\s+#/)[0].trim();
      channels.push({
        name: currentName,
        logo: currentLogo || undefined,
        category: currentCategory || undefined,
        streamUrl,
      });
      currentName = "";
      currentLogo = "";
      currentCategory = "";
    }
  }
  return channels;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|ico|svg)(\?[^\s|]*)?$/i;
const IMAGE_KEYWORD_RE = /\/(logo|icon|thumb|poster|banner|image|img)s?\//i;

function isStreamUrl(url: string): boolean {
  const protocols = ["http://", "https://", "rtmp://", "rtmps://", "rtsp://"];
  if (!protocols.some((p) => url.startsWith(p))) return false;
  if (url.endsWith(".html") || url.endsWith(".php")) return false;
  const path = url.split("?")[0];
  if (IMAGE_EXT_RE.test(path) && IMAGE_KEYWORD_RE.test(path)) return false;
  return true;
}

function isImageUrl(url: string): boolean {
  if (!url.startsWith("http://") && !url.startsWith("https://")) return false;
  const path = url.split("?")[0];
  return IMAGE_EXT_RE.test(path) || IMAGE_KEYWORD_RE.test(path);
}

function detectLinks(content: string) {
  const lines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const channels: { name: string; streamUrl: string; logo?: string }[] = [];

  for (const line of lines) {
    const parts = line.split("|").map((p) => p.trim()).filter(Boolean);

    if (parts.length >= 2) {
      const streamPart = parts.find((p) => isStreamUrl(p));
      const logoPart = parts.find((p) => isImageUrl(p));
      const namePart = parts.find((p) => !isStreamUrl(p) && !isImageUrl(p) && p.length > 0);
      if (streamPart) {
        channels.push({ name: namePart || `Canal ${channels.length + 1}`, streamUrl: streamPart, logo: logoPart });
        continue;
      }
    }

    const urlRe = /(?:https?|rtmp|rtmps|rtsp):\/\/[^\s\r\n"'<>|]+/g;
    const urls = line.match(urlRe) ?? [];
    const streams = urls.filter((u) => isStreamUrl(u));
    const images = urls.filter((u) => isImageUrl(u));

    for (const streamUrl of streams) {
      channels.push({ name: `Canal ${channels.length + 1}`, streamUrl, logo: images[0] });
    }
  }

  return channels;
}

router.get("/channels", async (req: Request, res: Response) => {
  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const userSession = await getUserSession(token);
  const adminSession = await getAdminSession(token);
  if (!userSession && !adminSession) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  if (userSession) {
    const [code] = await db.select().from(accessCodesTable).where(eq(accessCodesTable.id, userSession.codeId)).limit(1);
    if (!code || !code.isActive) { res.status(401).json({ error: "Code inactive" }); return; }
    if (code.expiresAt != null && code.expiresAt <= new Date()) { res.status(401).json({ error: "Code expired" }); return; }
  }

  const isAdmin = !!adminSession;

  const parsed = ListChannelsQueryParams.safeParse(req.query);
  const params = parsed.success ? parsed.data : {};

  const cacheKey = `channels:list:${isAdmin ? "admin" : "user"}:${params.category ?? ""}:${params.search ?? ""}`;
  const cached = cache.get<object[]>(cacheKey);
  if (cached) {
    res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
    res.json(cached);
    return;
  }

  let query = db.select().from(channelsTable).$dynamic();
  
  if (params.category) {
    query = query.where(eq(channelsTable.category, params.category));
  } else if (params.search) {
    query = query.where(ilike(channelsTable.name, `%${params.search}%`));
  }

  const channels = await query.orderBy(asc(channelsTable.order));
  const result = channels.map((c) => {
    const streamFormat = detectStreamFormat(c.streamUrl);
    return {
      ...c,
      createdAt: c.createdAt.toISOString(),
      streamUrl: c.streamUrl,
      backupStreamUrl: isAdmin ? c.backupStreamUrl : undefined,
      streamFormat,
    };
  });

  cache.set(cacheKey, result, TTL.MEDIUM);
  res.setHeader("Cache-Control", "private, max-age=30, stale-while-revalidate=60");
  res.json(result);
});

router.get("/channels/categories", async (req: Request, res: Response) => {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
  const userSession = await getUserSession(token);
  const adminSession = await getAdminSession(token);
  if (!userSession && !adminSession) { res.status(401).json({ error: "Unauthorized" }); return; }

  const cacheKey = "channels:categories";
  const cached = cache.get<string[]>(cacheKey);
  if (cached) {
    res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
    res.json(cached);
    return;
  }

  const rows = await db
    .selectDistinct({ category: channelsTable.category })
    .from(channelsTable)
    .orderBy(asc(channelsTable.category));
  const allCats = rows.map((r) => r.category).filter(Boolean) as string[];

  const [orderSetting] = await db
    .select({ value: settingsTable.value })
    .from(settingsTable)
    .where(eq(settingsTable.key, "channelCategoryOrder"))
    .limit(1);

  let result = allCats;
  if (orderSetting?.value) {
    try {
      const savedOrder: string[] = JSON.parse(orderSetting.value);
      const savedSet = new Set(savedOrder);
      const ordered = savedOrder.filter((c) => allCats.includes(c));
      const remaining = allCats.filter((c) => !savedSet.has(c));
      result = [...ordered, ...remaining];
    } catch {
      result = allCats;
    }
  }

  cache.set(cacheKey, result, TTL.LONG);
  res.setHeader("Cache-Control", "private, max-age=60, stale-while-revalidate=120");
  res.json(result);
});

router.get("/channels/external-playlist.m3u", requireAdminAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  if (req.adminSession?.role !== "admin") { res.sendStatus(403); return; }
  try {
    const state = JSON.parse(await readLiveState(process.env.LIVE_CONFIG_FILE || "/opt/supertv-live/channels.json", "utf8"));
    const channels = await db.select({ id: channelsTable.id, name: channelsTable.name, logo: channelsTable.logo, category: channelsTable.category })
      .from(channelsTable).orderBy(asc(channelsTable.order), asc(channelsTable.id));
    const playlist = externalPlaylist(channels, state.emissionKeys ?? {}, process.env.LIVE_PUBLIC_BASE || "https://167-233-103-143.sslip.io");
    if (!playlist) { res.status(404).json({ error: "Todavía no hay enlaces externos configurados." }); return; }
    res.attachment("SuperTV-canales.m3u").type("application/vnd.apple.mpegurl").send(playlist);
  } catch {
    res.status(503).json({ error: "No se pudo leer la lista de enlaces externos." });
  }
});

router.get("/channels/category-order", requireAdminAuth, async (_req: Request, res: Response) => {
  const [orderSetting] = await db
    .select({ value: settingsTable.value })
    .from(settingsTable)
    .where(eq(settingsTable.key, "channelCategoryOrder"))
    .limit(1);

  if (!orderSetting?.value) {
    res.json([]);
    return;
  }
  try {
    res.json(JSON.parse(orderSetting.value));
  } catch {
    res.json([]);
  }
});

router.post("/channels/category-order", requireAdminAuth, async (req: Request, res: Response) => {
  const { order } = req.body as { order?: unknown };
  if (!Array.isArray(order) || !order.every((o) => typeof o === "string")) {
    res.status(400).json({ error: "order must be an array of strings" });
    return;
  }
  await db
    .insert(settingsTable)
    .values({ key: "channelCategoryOrder", value: JSON.stringify(order), updatedAt: new Date() })
    .onConflictDoUpdate({
      target: settingsTable.key,
      set: { value: JSON.stringify(order), updatedAt: new Date() },
    });
  cache.invalidatePrefix("channels:");
  res.json({ success: true });
});

router.post("/channels/import", requireAdminAuth, async (req: Request, res: Response) => {
  const parsed = ImportChannelsBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  const { content, format } = parsed.data;
  let toImport: { name: string; logo?: string; category?: string; streamUrl: string }[] = [];

  if (format === "m3u" || (format === "auto" && content.includes("#EXTM3U"))) {
    toImport = parseM3U(content);
  } else {
    toImport = detectLinks(content);
  }

  let imported = 0;
  let failed = 0;
  const createdChannels = [];

  const maxOrder = await db
    .select({ max: sql<number>`coalesce(max(${channelsTable.order}), 0)` })
    .from(channelsTable);
  let orderStart = (maxOrder[0]?.max ?? 0) + 1;

  for (const ch of toImport) {
    try {
      const [created] = await db
        .insert(channelsTable)
        .values({ ...ch, order: orderStart++ })
        .returning();
      createdChannels.push({ ...created, createdAt: created.createdAt.toISOString() });
      imported++;
    } catch {
      failed++;
    }
  }

  cache.invalidatePrefix("channels:");
  res.json({ imported, failed, channels: createdChannels });
});

router.post("/channels/reorder", requireAdminAuth, async (req: Request, res: Response) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) {
    res.status(400).json({ error: "ids must be an array" });
    return;
  }
  await db.transaction(async (tx) => {
    for (let i = 0; i < ids.length; i++) {
      await tx.update(channelsTable).set({ order: i + 1 }).where(eq(channelsTable.id, ids[i]));
    }
  });
  cache.invalidatePrefix("channels:");
  res.json({ success: true });
});

const manifestRelaySecret = randomBytes(32);

function signManifestRelay(channelId: string, token: string, encoded: string): string {
  return createHmac("sha256", manifestRelaySecret).update(JSON.stringify([channelId, token, encoded])).digest("base64url");
}

let relayBufferSeconds = 12;
let relayBufferExpires = 0;
let relayBufferRequest: Promise<number> | undefined;

function getRelayBufferSeconds(): Promise<number> {
  if (Date.now() < relayBufferExpires) return Promise.resolve(relayBufferSeconds);
  if (relayBufferRequest) return relayBufferRequest;
  const base = process.env.LIVE_CONTROL_BASE || "http://127.0.0.1:8790";
  relayBufferRequest = fetch(new URL("/api/live/normal-buffer", base), { signal: AbortSignal.timeout(900) })
    .then(async response => {
      if (!response.ok) return relayBufferSeconds;
      const { seconds } = await response.json() as { seconds: number };
      if (Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= 60) relayBufferSeconds = seconds;
      return relayBufferSeconds;
    })
    .catch(() => relayBufferSeconds)
    .finally(() => {
      relayBufferExpires = Date.now() + 2000;
      relayBufferRequest = undefined;
    });
  return relayBufferRequest;
}

function rewriteM3u8(
  text: string,
  baseUrl: URL,
  channelId: string,
  token: string,
  bufferSeconds: number,
): string {
  const liveMedia = /^#EXTINF:/m.test(text) && !/^#EXT-X-ENDLIST\s*$/m.test(text);
  const lines = text.split(/\r?\n/).filter(line => !liveMedia || !line.startsWith("#EXT-X-START:"));
  if (liveMedia && bufferSeconds > 0) {
    lines.splice(lines.findIndex(line => line.trim() === "#EXTM3U") + 1, 0, `#EXT-X-START:TIME-OFFSET=-${bufferSeconds},PRECISE=YES`);
  }

  const relayUrl = (value: string, manifest: boolean) => {
    let absolute: URL;
    try { absolute = new URL(value, baseUrl); } catch { return value; }
    if (absolute.protocol !== "http:" && absolute.protocol !== "https:") return value;
    const encoded = Buffer.from(absolute.href).toString("base64url");
    return `/api/channels/${channelId}/hls-relay?s=${encoded}&token=${encodeURIComponent(token)}${manifest ? "&m=" + signManifestRelay(channelId, token, encoded) : ""}`;
  };
  let nextIsManifest = false;
  return lines.map(line => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      if (trimmed.startsWith("#EXT-X-STREAM-INF:")) nextIsManifest = true;
      const manifest = /^#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF|RENDITION-REPORT):/.test(trimmed);
      return line.replace(/URI="([^"]+)"/g, (_match, value: string) => `URI="${relayUrl(value, manifest)}"`);
    }
    const manifest = nextIsManifest;
    nextIsManifest = false;
    return relayUrl(trimmed, manifest);
  }).join("\n");
}

router.get("/channels/:id/hls-proxy", async (req: Request, res: Response) => {
  const auth = await checkHlsAuth(req, res);
  if (!auth.ok) return;

  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Invalid id" }); return; }

  const [channel] = await db.select().from(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  if (!channel) { res.status(404).json({ error: "Not found" }); return; }

  channelTracker.record(channel.id, channel.name);

  if (/^https?:\/\//i.test(channel.streamUrl)) {
    // Cache source text and add credentials separately for each viewer.
    const manifestCacheKey = `hls:source:${channel.id}:${channel.streamUrl}`;
    const cachedManifest = cache.get<{ text: string; base: string }>(manifestCacheKey);
    if (cachedManifest) {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.send(rewriteM3u8(cachedManifest.text, new URL(cachedManifest.base), String(channel.id), auth.token!, await getRelayBufferSeconds()));
      return;
    }

    for (const source of [channel.streamUrl, channel.backupStreamUrl].filter((url): url is string => !!url)) {
      try {
        const streamUpstream = await fetch(source, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; SuperTV/1.0)", Accept: "*/*" },
          signal: AbortSignal.timeout(channel.backupStreamUrl ? 8000 : 15000),
          redirect: "follow",
        });
        if (!streamUpstream.ok) {
          await streamUpstream.body?.cancel();
          continue;
        }
        const manifestText = await streamUpstream.text();
        if (!manifestText.trimStart().startsWith("#EXTM3U")) continue;
        const manifestBaseUrl = new URL(streamUpstream.url || source);
        if (channel.id === 430) prefetchEspnSegments(manifestText, manifestBaseUrl);
        const rewritten = rewriteM3u8(manifestText, manifestBaseUrl, String(channel.id), auth.token!, await getRelayBufferSeconds());
        cache.set(manifestCacheKey, { text: manifestText, base: manifestBaseUrl.href }, 3_000);
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.send(rewritten);
        return;
      } catch {}
    }
    res.status(502).send("Upstream error");
  } else {
    res.redirect(302, channel.streamUrl);
  }
});

router.get("/channels/:id/hls-relay", async (req: Request, res: Response) => {
  const auth = await checkHlsAuth(req, res);
  if (!auth.ok) return;

  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).send("Invalid id"); return; }

  const s = req.query.s;
  if (typeof s !== "string" || !s) { res.status(400).send("Missing segment"); return; }

  let segUrl: string;
  try {
    segUrl = Buffer.from(s, "base64url").toString("utf8");
  } catch {
    res.status(400).send("Invalid segment token");
    return;
  }

  if (!isSafeRelayUrl(segUrl)) {
    res.status(400).send("Invalid segment URL");
    return;
  }

  const urlClean = segUrl.toLowerCase().split("?")[0];
  const marker = req.query.m;
  if (marker !== undefined) {
    const expected = signManifestRelay(String(parsed.data.id), auth.token!, s);
    if (typeof marker !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(marker) ||
        !timingSafeEqual(Buffer.from(marker), Buffer.from(expected))) {
      res.status(400).send("Invalid playlist marker");
      return;
    }
  }
  const looksLikeManifest = marker !== undefined || urlClean.endsWith(".m3u8") || urlClean.includes("manifest");
  res.setHeader("Access-Control-Allow-Origin", "*");

  try {
    if (looksLikeManifest) {
      const upstream = await fetch(segUrl, {
        headers: { "User-Agent": "Mozilla/5.0 (compatible; SuperTV/1.0)", Accept: "*/*" },
        signal: AbortSignal.timeout(15000),
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        res.status(502).send("Playlist unavailable");
        return;
      }
      const text = await upstream.text();
      if (!text.trimStart().startsWith("#EXTM3U")) {
        res.status(502).send("Source did not return an HLS playlist");
        return;
      }
      const baseUrl = new URL(upstream.url || segUrl);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-cache");
      res.send(rewriteM3u8(text, baseUrl, String(parsed.data.id), auth.token!, await getRelayBufferSeconds()));
      return;
    }

    if (segUrl.startsWith("https://")) {
      res.redirect(302, segUrl);
      return;
    }

    // The final manifest can point to an HTTP-only host. Serve those segments
    // over the existing HTTPS relay without guessing an HTTPS origin URL.
    const segment = await loadHttpSegment(segUrl);
    res.setHeader("Content-Type", segment.contentType);
    res.setHeader("Cache-Control", "no-cache");
    res.send(segment.data);
  } catch {
    res.status(502).send("Failed to fetch HLS resource");
  }
});

router.get("/channels/:id/stream", async (req: Request, res: Response) => {
  const token = (req.query.token as string) || extractToken(req);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }

  const userSession = await getUserSession(token);
  const adminSession = await getAdminSession(token);

  if (!userSession && !adminSession) { res.status(401).json({ error: "Unauthorized" }); return; }

  if (userSession) {
    const [code] = await db.select().from(accessCodesTable).where(eq(accessCodesTable.id, userSession.codeId)).limit(1);
    if (!code || !code.isActive) { res.status(401).json({ error: "Code inactive" }); return; }
    if (code.expiresAt != null && code.expiresAt <= new Date()) { res.status(401).json({ error: "Code expired" }); return; }
  }

  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Invalid id" }); return; }

  let [channel] = await db.select().from(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  if (!channel) {
    const grace = deletedGrace.get(parsed.data.id);
    if (grace && Date.now() - grace.deletedAt < GRACE_MS) {
      channel = grace.channel as typeof channelsTable.$inferSelect;
    }
  }
  if (!channel) { res.status(404).json({ error: "Not found" }); return; }

  res.redirect(302, channel.streamUrl);
});

router.get("/channels/:id", async (req: Request, res: Response) => {
  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  let [channel] = await db
    .select()
    .from(channelsTable)
    .where(eq(channelsTable.id, parsed.data.id));
  if (!channel) {
    const grace = deletedGrace.get(parsed.data.id);
    if (grace && Date.now() - grace.deletedAt < GRACE_MS) {
      channel = grace.channel as typeof channelsTable.$inferSelect;
    }
  }
  if (!channel) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const token = extractToken(req);
  let isAdmin = false;
  if (token) {
    const adminSession = await getAdminSession(token);
    if (adminSession) isAdmin = true;
  }

  res.json({ ...channel, createdAt: channel.createdAt.toISOString(), streamUrl: isAdmin ? channel.streamUrl : null, backupStreamUrl: isAdmin ? channel.backupStreamUrl : undefined });
});

function validBackupUrl(value: string | null | undefined, primary: string) {
  if (value == null) return true;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.href !== new URL(primary).href;
  } catch {
    return false;
  }
}

router.post("/channels", requireAdminAuth, async (req: Request, res: Response) => {
  const parsed = CreateChannelBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }

  if (!validBackupUrl(parsed.data.backupStreamUrl, parsed.data.streamUrl)) {
    res.status(400).json({ error: "El enlace de respaldo debe ser HTTP o HTTPS y distinto del principal." });
    return;
  }
  const maxOrder = await db
    .select({ max: sql<number>`coalesce(max(${channelsTable.order}), 0)` })
    .from(channelsTable);
  const order = parsed.data.order ?? (maxOrder[0]?.max ?? 0) + 1;

  const [created] = await db
    .insert(channelsTable)
    .values({ ...parsed.data, order } as InsertChannel)
    .returning();
  cache.invalidatePrefix("channels:");
  res.status(201).json({ ...created, createdAt: created.createdAt.toISOString() });
});

router.put("/channels/:id", requireAdminAuth, async (req: Request, res: Response) => {
  const params = UpdateChannelParams.safeParse(req.params);
  const body = UpdateChannelBody.safeParse(req.body);
  if (!params.success || !body.success) {
    res.status(400).json({ error: "Invalid request" });
    return;
  }
  if (!validBackupUrl(body.data.backupStreamUrl, body.data.streamUrl)) {
    res.status(400).json({ error: "El enlace de respaldo debe ser HTTP o HTTPS y distinto del principal." });
    return;
  }
  const [updated] = await db
    .update(channelsTable)
    .set(body.data)
    .where(eq(channelsTable.id, params.data.id))
    .returning();
  if (!updated) {
    res.status(404).json({ error: "Not found" });
    return;
  }
  cache.invalidatePrefix("channels:");
  cache.invalidatePrefix(`hls:source:${updated.id}:`);
  res.json({ ...updated, createdAt: updated.createdAt.toISOString() });
});

router.patch("/channels/:id/category", requireAdminAuth, async (req: Request, res: Response) => {
  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Invalid id" }); return; }
  const { category } = req.body as { category?: unknown };
  const cat = category === null || category === "" ? null : typeof category === "string" ? category.trim() : null;
  const [updated] = await db
    .update(channelsTable)
    .set({ category: cat ?? undefined })
    .where(eq(channelsTable.id, parsed.data.id))
    .returning();
  if (!updated) { res.status(404).json({ error: "Not found" }); return; }
  cache.invalidatePrefix("channels:");
  res.json({ ...updated, createdAt: updated.createdAt.toISOString() });
});

router.patch("/channels/bulk-category", requireAdminAuth, async (req: Request, res: Response) => {
  const { ids, category } = req.body as { ids?: unknown; category?: unknown };
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'number')) {
    res.status(400).json({ error: "ids must be a non-empty array of numbers" });
    return;
  }
  const cat = category === null || category === '' ? null : typeof category === 'string' ? category.trim() : null;
  await db.update(channelsTable)
    .set({ category: cat ?? undefined })
    .where(inArray(channelsTable.id, ids as number[]));
  cache.invalidatePrefix("channels:");
  res.json({ success: true, updated: ids.length });
});

router.delete("/channels/bulk", requireAdminAuth, async (req: Request, res: Response) => {
  const { ids } = req.body as { ids?: unknown };
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(id => typeof id === 'number')) {
    res.status(400).json({ error: "ids must be a non-empty array of numbers" });
    return;
  }
  const toGrace = await db.select().from(channelsTable).where(inArray(channelsTable.id, ids as number[]));
  const graceNow = Date.now();
  for (const ch of toGrace) { deletedGrace.set(ch.id, { channel: ch, deletedAt: graceNow }); }
  await db.delete(channelsTable).where(inArray(channelsTable.id, ids as number[]));
  cache.invalidatePrefix("channels:");
  res.json({ success: true, deleted: ids.length });
});

router.delete("/channels/:id", requireAdminAuth, async (req: Request, res: Response) => {
  const parsed = DeleteChannelParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }
  const [toGraceSingle] = await db.select().from(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  if (toGraceSingle) { deletedGrace.set(toGraceSingle.id, { channel: toGraceSingle, deletedAt: Date.now() }); }
  await db.delete(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  cache.invalidatePrefix("channels:");
  res.json({ success: true, message: "Deleted" });
});

// Channel status — tells the client if a channel still exists or is in grace period
router.get("/channels/:id/status", async (req: Request, res: Response) => {
  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Invalid id" }); return; }
  const [ch] = await db.select({ id: channelsTable.id }).from(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  if (ch) { res.json({ exists: true, deleted: false }); return; }
  const grace = deletedGrace.get(parsed.data.id);
  if (grace) {
    res.json({ exists: true, deleted: true, deletedAt: new Date(grace.deletedAt).toISOString(), gracePeriodEnd: new Date(grace.deletedAt + GRACE_MS).toISOString() });
    return;
  }
  res.json({ exists: false, deleted: true });
});

// Now-playing heartbeat — client posts this every 30 s while watching a channel
router.post("/channels/:id/now-playing", async (req: Request, res: Response) => {
  const token = extractToken(req);
  if (!token) { res.status(401).json({ error: "Unauthorized" }); return; }
  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) { res.status(400).json({ error: "Invalid id" }); return; }
  const userSession = await getUserSession(token);
  if (!userSession) { res.json({ ok: true }); return; }
  let channelName: string | undefined;
  const [ch] = await db.select({ name: channelsTable.name }).from(channelsTable).where(eq(channelsTable.id, parsed.data.id));
  if (ch) { channelName = ch.name; }
  else { const g = deletedGrace.get(parsed.data.id); if (g) channelName = g.channel.name; }
  if (!channelName) { res.json({ ok: true }); return; }
  const [code] = await db.select({ id: accessCodesTable.id, code: accessCodesTable.code, name: accessCodesTable.name })
    .from(accessCodesTable).where(eq(accessCodesTable.id, userSession.codeId)).limit(1);
  if (!code) { res.json({ ok: true }); return; }
  liveTracker.update(token, { codeId: code.id, codeCode: code.code, codeName: code.name, channelId: parsed.data.id, channelName });
  await db.update(sessionsTable).set({ lastActiveAt: new Date() }).where(eq(sessionsTable.token, token));
  res.json({ ok: true });
});

router.post("/channels/:id/test-stream", requireAdminAuth, async (req: Request, res: Response) => {
  const parsed = GetChannelParams.safeParse(req.params);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid id" });
    return;
  }

  const [channel] = await db
    .select()
    .from(channelsTable)
    .where(eq(channelsTable.id, parsed.data.id));

  if (!channel) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const url = channel.streamUrl;
  const startTime = Date.now();

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);

    const response = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
      headers: {
        "User-Agent": "SuperTV/1.0",
      },
    }).catch(async () => {
      return fetch(url, {
        method: "GET",
        signal: controller.signal,
        headers: {
          "User-Agent": "SuperTV/1.0",
          Range: "bytes=0-0",
        },
      });
    });

    clearTimeout(timeout);
    const latency = Date.now() - startTime;

    const ok = response.status >= 200 && response.status < 400;
    res.json({
      ok,
      status: response.status,
      latencyMs: latency,
      url,
      message: ok
        ? `Enlace activo (${response.status}) - ${latency}ms`
        : `El servidor respondió con error ${response.status}`,
    });
  } catch (err: unknown) {
    const latency = Date.now() - startTime;
    const error = err instanceof Error ? err : null;
    const isTimeout = error?.name === "AbortError";
    res.json({
      ok: false,
      status: 0,
      latencyMs: latency,
      url,
      message: isTimeout
        ? "Tiempo de espera agotado (8s) — el enlace no responde"
        : `No se pudo conectar: ${error?.message ?? "error desconocido"}`,
    });
  }
});


// ---------------------------------------------------------------------------
// Export segment cache stats for the admin panel
// ---------------------------------------------------------------------------
export function getSegmentCacheStats() {
  const now = Date.now();
  let active = 0;
  let totalBytes = 0;
  for (const [, v] of segmentCache) {
    if (now <= v.expiresAt) {
      active++;
      totalBytes += v.data.length;
    }
  }
  return {
    totalEntries: segmentCache.size,
    activeEntries: active,
    maxEntries: SEG_CACHE_MAX,
    totalMB: (totalBytes / 1024 / 1024).toFixed(2),
    ttlSeconds: SEG_CACHE_TTL_MS / 1000,
  };
}

export default router;
