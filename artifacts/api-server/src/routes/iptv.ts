import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { Router, type Request, type Response } from "express";
import { asc, eq, inArray, sql } from "drizzle-orm";
import { channelsTable, db, iptvUsersTable, iptvSharedPlaylistTable, type IptvImportedChannel, type IptvSharedEntry, type IptvProvider } from "@workspace/db";
import { requireAdminAuth } from "../lib/auth.js";

import { providerAvailable } from "../lib/iptv-import.js";
import { decryptResource, encryptResource, importChannels, parsePlaylist, providerCatalog, providerFromChannel, providerMedia, relayImported } from "../lib/iptv-import.js";

const router = Router();
const importedId = 1_000_000_000;
const firstSharedIndex = 20_000;
const maxImportedIndex = 2_147_483_647 - importedId;
type Account = typeof iptvUsersTable.$inferSelect;
function derivePassword(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key));
  });
}
const publicBase = (process.env.IPTV_PUBLIC_BASE || "https://167-233-103-143.sslip.io").replace(/\/+$/, "");
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/;
const fileUsernamePattern = /^iptv-[a-f0-9]{20}@supertv2\.com$/;
const shortFileUsernamePattern = /^m3[acdefghjkmnpqrtuvwxy346789]{6}$/;
const fileCodeAlphabet = "acdefghjkmnpqrtuvwxy346789";
const keyPattern = /^iptv_[A-Za-z0-9_-]{43}$/;
const hlsUrl = /\.m3u8(?:[?#]|$)|\/hls\//i;
const userFields = {
  id: iptvUsersTable.id, username: iptvUsersTable.username, channelIds: iptvUsersTable.channelIds,
  enabled: iptvUsersTable.enabled, expiresAt: iptvUsersTable.expiresAt, sharedM3u: iptvUsersTable.sharedM3u,
  importedCount: sql<number>`jsonb_array_length(${iptvUsersTable.importedChannels})`,
};

function fileAccount(username: string) {
  return fileUsernamePattern.test(username) || shortFileUsernamePattern.test(username);
}

function accessUrl(id: number, username: string, playlistKey: string) {
  if (fileAccount(username)) return `${publicBase}/m/${id.toString(36)}-${playlistKey.slice(5, 21)}.m3u`;
  return `${publicBase}/api/iptv/list.m3u8?key=${playlistKey}`;
}

function active(account: { enabled: boolean; expiresAt: Date | null } | undefined) {
  return !!account?.enabled && (!account.expiresAt || account.expiresAt.getTime() > Date.now());
}

function daysFrom(value: unknown): number | null {
  if (!value || typeof value !== "object" || !("amount" in value) || !("unit" in value)) return null;
  const { amount, unit } = value;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount <= 0) return null;
  const factor = unit === "days" ? 1 : unit === "months" ? 30 : unit === "years" ? 365 : 0;
  return factor && amount * factor <= 36500 ? amount * factor : null;
}

async function passwordHashFor(password: string) {
  const salt = randomBytes(16).toString("hex");
  return salt + ":" + (await derivePassword(password, salt)).toString("hex");
}

async function authenticate(usernameInput: unknown, password: unknown) {
  const username = typeof usernameInput === "string" ? usernameInput.toLowerCase() : "";
  if ((!usernamePattern.test(username) && !fileUsernamePattern.test(username)) || typeof password !== "string" || password.length < 8 || password.length > 128) return null;
  const [user] = await db.select().from(iptvUsersTable).where(eq(iptvUsersTable.username, username));
  if (!user || !active(user) || !keyPattern.test(user.playlistKey)) return null;
  const [salt, hash] = user.passwordHash.split(":");
  const expected = Buffer.from(hash, "hex");
  const actual = await derivePassword(password, salt);
  return expected.length === actual.length && timingSafeEqual(actual, expected) ? user : null;
}

async function assignedChannels(ids: number[]) {
  if (!ids.length) return [];
  const rows = await db.select().from(channelsTable).where(inArray(channelsTable.id, ids)).orderBy(asc(channelsTable.order), asc(channelsTable.id));
  return rows.filter(channel => hlsUrl.test(channel.streamUrl));
}

function playbackUrl(id: number, key: string) {
  return `${publicBase}/api/live/channels/${id}/master.m3u8?key=${encodeURIComponent(key)}`;
}

function onlyAdmin(req: Request, res: Response, next: () => void) {
  if (req.adminSession?.role !== "admin") {
    res.status(403).json({ error: "Solo el administrador puede gestionar IPTV." });
    return;
  }
  next();
}

function m3uText(value: string | null) {
  return (value ?? "").replace(/[\x00-\x1f\x7f"]/g, " ").trim();
}

function protectResponse(res: Response) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

function importedUrl(user: Pick<Account, "playlistKey" | "passwordHash">, index: number, resource?: string) {
  const url = new URL(`/api/iptv/imported/${index + importedId}`, publicBase);
  url.searchParams.set("key", user.playlistKey);
  if (resource) url.searchParams.set("resource", encryptResource(resource, user.passwordHash));
  return url.href;
}

const sharedMeta = {
  filename: iptvSharedPlaylistTable.filename, updatedAt: iptvSharedPlaylistTable.updatedAt,
  count: sql<number>`(SELECT count(*)::int FROM jsonb_object_keys(${iptvSharedPlaylistTable.channels}))`,
};

async function sharedStatus() {
  const [row] = await db.select(sharedMeta).from(iptvSharedPlaylistTable).where(eq(iptvSharedPlaylistTable.id, 1));
  return row ?? null;
}

function channelIdentity(channel: IptvImportedChannel) {
  return channel.epg
    ? JSON.stringify([channel.epg.toLowerCase(), channel.name.toLowerCase()])
    : JSON.stringify([channel.name.toLowerCase(), channel.category.toLowerCase()]);
}

async function importedEntries(user: Account): Promise<[number, IptvImportedChannel][]> {
  if (user.sharedM3u) {
    const [shared] = await db.select({ channels: iptvSharedPlaylistTable.channels })
      .from(iptvSharedPlaylistTable).where(eq(iptvSharedPlaylistTable.id, 1));
    if (shared) return Object.entries(shared.channels).sort(([, a], [, b]) => a.position - b.position)
      .map(([index, channel]) => [Number(index), channel]);
  }
  const entries = [...user.importedChannels.entries()];
  const provider = user.provider;
  if (user.sharedM3u || !provider || await providerAvailable(provider)) return entries;
  return entries.filter(([, channel]) => {
    if ("origin" in channel) return channel.origin === "m3u";
    const source = providerFromChannel(channel);
    return !source || source.server !== provider.server || source.username !== provider.username || source.password !== provider.password;
  });
}

router.get("/iptv/admin/shared-m3u", requireAdminAuth, onlyAdmin, async (_req, res) => {
  protectResponse(res);
  res.json(await sharedStatus());
});

router.put("/iptv/admin/shared-m3u", requireAdminAuth, onlyAdmin, async (req, res) => {
  protectResponse(res);
  const { m3uText: text, filename } = req.body ?? {};
  let parsed: IptvImportedChannel[];
  try {
    if (typeof text !== "string" || Buffer.byteLength(text) > 1536 * 1024) throw new Error("Invalid M3U upload");
    parsed = parsePlaylist(text);
  } catch {
    res.status(422).json({ error: "Sube un M3U válido de hasta 1,5 MB con canales en vivo." });
    return;
  }
  const name = typeof filename === "string" ? m3uText(filename).slice(0, 150) || "lista.m3u" : "lista.m3u";
  const saved = await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(901753041)`);
    const [before] = await tx.select().from(iptvSharedPlaylistTable).where(eq(iptvSharedPlaylistTable.id, 1));
    let nextIndex = before?.nextIndex ?? firstSharedIndex;
    const available = new Map<string, string[]>();
    for (const [index, channel] of Object.entries(before?.channels ?? {})) {
      const identity = channelIdentity(channel);
      const siblings = available.get(identity) ?? [];
      siblings.push(index);
      available.set(identity, siblings);
    }
    const channels: Record<string, IptvSharedEntry> = {};
    for (const [position, channel] of parsed.entries()) {
      const identity = channelIdentity(channel);
      const index = available.get(identity)?.shift() ?? String(nextIndex++);
      channels[index] = { ...channel, position };
    }
    const data = { filename: name, nextIndex, channels, updatedAt: new Date() };
    await tx.insert(iptvSharedPlaylistTable).values({ id: 1, ...data })
      .onConflictDoUpdate({ target: iptvSharedPlaylistTable.id, set: data });
    return { filename: name, updatedAt: data.updatedAt, count: parsed.length };
  });
  res.json(saved);
});

async function sendPlaylist(res: Response, user: Account) {
  const channels = await assignedChannels(user.channelIds);
  const lines = ["#EXTM3U"];
  for (const channel of channels) {
    const name = m3uText(channel.name);
    lines.push(`#EXTINF:-1 tvg-id="${channel.id}" tvg-name="${name}" tvg-logo="${m3uText(channel.logo)}" group-title="${m3uText(channel.category)}",${name}`);
    lines.push(playbackUrl(channel.id, user.playlistKey));
  }
  for (const [, channel] of await importedEntries(user)) {
    const name = m3uText(channel.name);
    lines.push(`#EXTINF:-1 tvg-id="${m3uText(channel.epg)}" tvg-name="${name}" tvg-logo="${m3uText(channel.logo)}" group-title="${m3uText(channel.category)}",${name}`);
    lines.push(channel.url);
  }
  protectResponse(res);
  res.type("application/vnd.apple.mpegurl").send(lines.join("\n") + "\n");
}

router.get("/iptv/admin/users", requireAdminAuth, onlyAdmin, async (_req, res) => {
  protectResponse(res);
  const [users, shared] = await Promise.all([
    db.select(userFields).from(iptvUsersTable).orderBy(asc(iptvUsersTable.username)), sharedStatus(),
  ]);
  res.json(users.map(user => shared && user.sharedM3u ? { ...user, importedCount: shared.count } : user));
});

router.get("/iptv/admin/channels", requireAdminAuth, onlyAdmin, async (_req, res) => {
  const channels = await db.select().from(channelsTable).orderBy(asc(channelsTable.order), asc(channelsTable.id));
  res.json(channels.filter(channel => hlsUrl.test(channel.streamUrl)).map(({ id, name, logo, category }) => ({ id, name, logo, category })));
});

async function createUser(req: Request, res: Response, mode: "catalog" | "merge" | "file") {
  const fromFile = mode === "file";
  const enteredUsername = typeof req.body?.username === "string" ? req.body.username.trim().toLowerCase() : "";
  const username = fromFile
    ? "m3" + Array.from({ length: 6 }, () => fileCodeAlphabet[randomInt(fileCodeAlphabet.length)]).join("")
    : enteredUsername;
  const enteredPassword = req.body?.password;
  const password = fromFile && (enteredPassword === undefined || enteredPassword === "") ? username : enteredPassword;
  if (fromFile && (typeof password !== "string" || password.length < 8 || password.length > 128)) {
    res.status(400).json({ error: "La contraseña debe tener entre 8 y 128 caracteres." });
    return;
  }
  const channelIds = mode === "catalog" ? req.body?.channelIds : [];
  const days = req.body?.duration === undefined ? 30 : daysFrom(req.body.duration);
  if (days === null || (!fromFile && !usernamePattern.test(username)) || typeof password !== "string" || password.length < 8 || password.length > 128 ||
      !Array.isArray(channelIds) || (mode === "catalog" && channelIds.length < 1) || channelIds.length > 2000 ||
      channelIds.some(id => !Number.isInteger(id) || id < 1 || id > 2147483647)) {
    res.status(400).json({ error: fromFile ? "La duración del servicio debe ser válida." : "Usa un nombre de 3 a 32 caracteres, una contraseña de 8 a 128 y selecciona canales." });
    return;
  }
  const ids = [...new Set<number>(channelIds)];
  const channels = ids.length ? await db.select().from(channelsTable).where(inArray(channelsTable.id, ids)) : [];
  if (channels.length !== ids.length || channels.some(channel => !hlsUrl.test(channel.streamUrl))) {
    res.status(400).json({ error: "Selecciona canales HLS disponibles." });
    return;
  }
  let importedChannels: IptvImportedChannel[] = [];
  let provider: IptvProvider | null = null;
  try {
    if (mode === "merge") {
      const result = await importChannels(req.body);
      importedChannels = result.channels;
      provider = result.provider;
    }
    if (fromFile && !(await sharedStatus())) {
      res.status(409).json({ error: "Guarda primero la lista M3U compartida." });
      return;
    }
  } catch {
    res.status(422).json({ error: fromFile ? "Sube un M3U válido de hasta 1,5 MB con enlaces de canales en vivo." : "No se pudieron unir las listas. Comprueba los datos del proveedor y que tu M3U contenga canales válidos." });
    return;
  }
  const passwordHash = await passwordHashFor(password);
  const expiresAt = new Date(Date.now() + days * 86400000);
  const playlistKey = "iptv_" + randomBytes(32).toString("base64url");
  const [created] = await db.insert(iptvUsersTable).values({ username, passwordHash, playlistKey, channelIds: ids, expiresAt, importedChannels, provider, sharedM3u: fromFile })
    .onConflictDoNothing({ target: iptvUsersTable.username }).returning(userFields);
  if (!created) { res.status(409).json({ error: "Ese usuario IPTV ya existe." }); return; }
  protectResponse(res);
  res.status(201).json({ ...created, accessUrl: accessUrl(created.id, created.username, playlistKey), ...(fromFile ? { password, serverUrl: publicBase } : {}) });
}
router.post("/iptv/admin/users", requireAdminAuth, onlyAdmin, (req, res) => createUser(req, res, "catalog"));
router.post("/iptv/admin/merge", requireAdminAuth, onlyAdmin, (req, res) => createUser(req, res, "merge"));

router.post("/iptv/admin/from-m3u", requireAdminAuth, onlyAdmin, (req, res) => createUser(req, res, "file"));

router.patch("/iptv/admin/users/:id", requireAdminAuth, onlyAdmin, async (req, res) => {
  const id = Number(req.params.id);
  const { enabled, password, duration } = req.body ?? {};
  const days = duration === undefined ? undefined : daysFrom(duration);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647 || (enabled !== undefined && typeof enabled !== "boolean") ||
      (password !== undefined && (typeof password !== "string" || password.length < 8 || password.length > 128)) ||
      days === null || (enabled === undefined && password === undefined && days === undefined)) {
    res.status(400).json({ error: "Datos de la cuenta IPTV inválidos." }); return;
  }
  const [updated] = await db.update(iptvUsersTable).set({
    ...(enabled !== undefined ? { enabled } : {}),
    ...(days !== undefined ? { expiresAt: sql`greatest(coalesce(${iptvUsersTable.expiresAt}, now()), now()) + ${days} * interval '1 day'` } : {}),
    ...(password !== undefined ? {
      passwordHash: await passwordHashFor(password), playlistKey: "iptv_" + randomBytes(32).toString("base64url"), deviceLeases: {},
    } : {}),
  }).where(eq(iptvUsersTable.id, id)).returning(userFields);
  if (!updated) { res.sendStatus(404); return; }
  res.json(updated);
});

router.delete("/iptv/admin/users/:id", requireAdminAuth, onlyAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) { res.sendStatus(400); return; }
  const [deleted] = await db.delete(iptvUsersTable).where(eq(iptvUsersTable.id, id)).returning({ id: iptvUsersTable.id });
  if (!deleted) { res.sendStatus(404); return; }
  res.status(204).end();
});

router.get("/iptv/admin/users/:id/access", requireAdminAuth, onlyAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) { res.sendStatus(400); return; }
  const [user] = await db.select().from(iptvUsersTable).where(eq(iptvUsersTable.id, id));
  if (!user || !active(user)) { res.status(404).json({ error: "La cuenta IPTV no está activa." }); return; }
  protectResponse(res);
  res.json({ url: accessUrl(user.id, user.username, user.playlistKey) });
});

router.get("/iptv/admin/users/:id/list.m3u8", requireAdminAuth, onlyAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) { res.sendStatus(400); return; }
  const [user] = await db.select().from(iptvUsersTable).where(eq(iptvUsersTable.id, id));
  if (!user || !active(user)) { res.status(404).json({ error: "La cuenta IPTV no está activa." }); return; }
  await sendPlaylist(res, user);
});

router.get("/iptv/m/:code.m3u", async (req, res) => {
  protectResponse(res);
  const match = /^([a-z0-9]{1,6})-([A-Za-z0-9_-]{16})$/.exec(req.params.code);
  const id = match ? parseInt(match[1], 36) : 0;
  if (!match || id < 1 || id > 2147483647) { res.sendStatus(401); return; }
  const [user] = await db.select().from(iptvUsersTable).where(eq(iptvUsersTable.id, id));
  if (!user || !active(user) || !fileAccount(user.username) || !keyPattern.test(user.playlistKey) ||
    !timingSafeEqual(Buffer.from(match[2]), Buffer.from(user.playlistKey.slice(5, 21)))) {
    res.sendStatus(401); return;
  }
  await sendPlaylist(res, user);
});

router.get("/iptv/list.m3u8", async (req, res) => {
  protectResponse(res);
  const key = req.query.key;
  if (typeof key === "string" && keyPattern.test(key)) {
    const [account] = await db.select().from(iptvUsersTable).where(eq(iptvUsersTable.playlistKey, key));
    if (!account || !active(account)) { res.sendStatus(401); return; }
    await sendPlaylist(res, account);
    return;
  }
  let userInput: string | undefined;
  let password: string | undefined;
  const authorization = req.headers.authorization;
  if (authorization?.startsWith("Basic ") && authorization.length <= 256) {
    const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator !== -1) {
      userInput = decoded.slice(0, separator);
      password = decoded.slice(separator + 1);
    }
  }
  const user = await authenticate(userInput, password);
  if (!user) {
    res.setHeader("WWW-Authenticate", 'Basic realm="Super TV IPTV", charset="UTF-8"');
    res.sendStatus(401); return;
  }
  await sendPlaylist(res, user);
});

router.get("/iptv/get.php", async (req, res) => {
  protectResponse(res);
  const user = await authenticate(req.query.username, req.query.password);
  if (!user) { res.sendStatus(401); return; }
  await sendPlaylist(res, user);
});

const catalogActions = new Map([
  ["get_vod_categories", ""], ["get_vod_streams", "category_id"], ["get_vod_info", "vod_id"],
  ["get_series_categories", ""], ["get_series", "category_id"], ["get_series_info", "series_id"],
]);

function accountProvider(user: Pick<Account, "provider" | "importedChannels" | "sharedM3u">) {
  return user.provider ?? (user.sharedM3u ? null : providerFromChannel(user.importedChannels.at(-1)));
}

router.get("/iptv/player_api.php", async (req, res) => {
  protectResponse(res);
  const user = await authenticate(req.query.username, req.query.password);
  if (!user) { res.status(401).json({ user_info: { auth: 0, status: "Disabled" } }); return; }
  const action = req.query.action;
  const url = new URL(publicBase);
  if (!action) {
    res.json({
      user_info: { username: user.username, auth: 1, status: "Active", max_connections: user.sharedM3u ? "0" : "5",
        exp_date: user.expiresAt ? String(Math.floor(user.expiresAt.getTime() / 1000)) : null,
        allowed_output_formats: ["m3u8"] },
      server_info: { url: url.hostname, server_protocol: url.protocol.slice(0, -1),
        port: url.port || (url.protocol === "https:" ? "443" : "80"),
        https_port: url.port || "443", timezone: "UTC", timestamp_now: Math.floor(Date.now() / 1000) },
    });
    return;
  }
  if (typeof action === "string" && catalogActions.has(action)) {
    const provider = accountProvider(user);
    if (!provider) { res.json([]); return; }
    if (user.provider && !user.sharedM3u && !(await providerAvailable(provider))) {
      res.json(action.endsWith("_info") ? {} : []);
      return;
    }
    const param = catalogActions.get(action);
    const value = param && req.query[param];
    if ((value !== undefined && value !== "" && (typeof value !== "string" || !/^\d{1,15}$/.test(value))) ||
      (action.endsWith("_info") && !value)) { res.sendStatus(400); return; }
    const params = new URLSearchParams();
    if (param && typeof value === "string" && value !== "0") params.set(param, value);
    try { res.type("application/json").send(await providerCatalog(provider, action, params)); }
    catch {
      if (user.provider && !user.sharedM3u && !action.endsWith("_info")) {
        res.json([]);
      } else {
        res.status(502).json({ error: "El catálogo del proveedor no está disponible." });
      }
    }
    return;
  }
  if (action !== "get_live_categories" && action !== "get_live_streams") { res.json([]); return; }
  const channels = await assignedChannels(user.channelIds);
  const entries = await importedEntries(user);
  const streams = [
    ...channels.map(channel => ({ ...channel, epg: null, source: playbackUrl(channel.id, user.playlistKey) })),
    ...entries.map(([index, channel]) => ({ id: importedId + index, name: channel.name, logo: channel.logo,
      category: channel.category, epg: channel.epg || null, source: channel.url })),
  ];
  const categories = [...new Set(streams.map(channel => channel.category || "En vivo"))];
  if (!entries.length) categories.sort();
  if (action === "get_live_categories") {
    res.json(categories.map((category_name, index) => ({ category_id: String(index + 1), category_name, parent_id: 0 })));
    return;
  }
  res.json(streams.flatMap((channel, index) => {
    const category_id = String(categories.indexOf(channel.category || "En vivo") + 1);
    if (req.query.category_id && req.query.category_id !== "0" && req.query.category_id !== category_id) return [];
    return [{ num: index + 1, name: channel.name, stream_type: "live", stream_id: channel.id,
      stream_icon: channel.logo || "", epg_channel_id: channel.epg, category_id, tv_archive: 0,
      direct_source: channel.source }];
  }));
});

router.get("/iptv/live/:username/:password/:stream", async (req, res) => {
  protectResponse(res);
  const user = await authenticate(req.params.username, req.params.password);
  if (!user) { res.sendStatus(401); return; }
  const match = /^(\d+)(?:\.m3u8|\.ts)?$/.exec(req.params.stream);
  const id = Number(match?.[1]);
  if (match && id >= importedId) {
    const channel = (await importedEntries(user)).find(([index]) => index === id - importedId)?.[1];
    if (!channel && user.sharedM3u && user.importedChannels[id - importedId]) {
      res.redirect(302, importedUrl(user, id - importedId));
      return;
    }
    if (!channel) { res.sendStatus(404); return; }
    res.redirect(302, channel.url);
    return;
  }
  if (!match || !user.channelIds.includes(id)) { res.sendStatus(404); return; }
  res.redirect(302, playbackUrl(id, user.playlistKey));
});

router.get("/iptv/imported/:id", async (req, res) => {
  protectResponse(res);
  const key = req.query.key;
  let index = Number(req.params.id) - importedId;
  if (typeof key !== "string" || !keyPattern.test(key) || !Number.isSafeInteger(index) || index < 0 || index > maxImportedIndex) {
    res.sendStatus(401); return;
  }
  const [user] = await db.select({
    provider: iptvUsersTable.provider, id: iptvUsersTable.id, sharedM3u: iptvUsersTable.sharedM3u, enabled: iptvUsersTable.enabled, expiresAt: iptvUsersTable.expiresAt,
    playlistKey: iptvUsersTable.playlistKey, passwordHash: iptvUsersTable.passwordHash,
    channel: sql<IptvImportedChannel | null>`${iptvUsersTable.importedChannels} -> ${index}::int`,
  }).from(iptvUsersTable).where(eq(iptvUsersTable.playlistKey, key));
  if (!user || !active(user)) { res.sendStatus(404); return; }
  let channel = user.channel;
  let mediaUser = user;
  if (user.sharedM3u) {
    const [shared] = await db.select({ channel: sql<IptvImportedChannel | null>`${iptvSharedPlaylistTable.channels} -> ${String(index)}::text` })
      .from(iptvSharedPlaylistTable).where(eq(iptvSharedPlaylistTable.id, 1));
    if (shared) {
      channel = shared.channel;
      if (!channel && index < firstSharedIndex && user.channel) {
        const identity = channelIdentity(user.channel);
        const [list] = await db.select({ channels: iptvSharedPlaylistTable.channels })
          .from(iptvSharedPlaylistTable).where(eq(iptvSharedPlaylistTable.id, 1));
        const match = Object.entries(list?.channels ?? {}).find(([, entry]) => channelIdentity(entry) === identity);
        if (match) { index = Number(match[0]); channel = match[1]; }
      }
      if (channel) mediaUser = { ...user, passwordHash: user.passwordHash + "\0" + channel.url };
    }
  } else if (index >= firstSharedIndex) channel = null;
  if (!channel) { res.sendStatus(404); return; }
  const logo = req.query.logo === "1";
  if (logo && !/^https?:\/\//i.test(channel.logo)) { res.sendStatus(404); return; }
  try {
    const resource = req.query.resource;
    const origin = logo ? channel.logo : typeof resource === "string" ? decryptResource(resource, mediaUser.passwordHash) : channel.url;
    res.redirect(302, origin);
  } catch { if (!res.headersSent && !res.destroyed) res.sendStatus(502); }
});

function vodResourceUrl(user: Pick<Account, "playlistKey" | "passwordHash">, resource: string) {
  const url = new URL("/api/iptv/vod-resource", publicBase);
  url.searchParams.set("key", user.playlistKey);
  url.searchParams.set("resource", encryptResource(resource, user.passwordHash));
  return url.href;
}

router.get(["/iptv/movie/:username/:password/:stream", "/iptv/series/:username/:password/:stream"], async (req, res) => {
  protectResponse(res);
  const user = await authenticate(req.params.username, req.params.password);
  if (!user) { res.sendStatus(401); return; }
  const provider = accountProvider(user);
  const kind = req.path.startsWith("/iptv/movie/") ? "movie" : "series";
  const { stream } = req.params;
  if (!provider || typeof kind !== "string" || typeof stream !== "string" ||
      !/^\d{1,15}(?:\.[a-z0-9]{1,8})?$/i.test(stream)) { res.sendStatus(404); return; }
  if (user.provider && !user.sharedM3u) {
    res.redirect(302, providerMedia(provider, kind, stream));
    return;
  }
  await deliverMedia(req, res, user, providerMedia(provider, kind, stream), url => vodResourceUrl(user, url));
});

router.get("/iptv/vod-resource", async (req, res) => {
  protectResponse(res);
  const { key, resource } = req.query;
  if (typeof key !== "string" || !keyPattern.test(key) || typeof resource !== "string") { res.sendStatus(401); return; }
  const [user] = await db.select({
    id: iptvUsersTable.id, enabled: iptvUsersTable.enabled, expiresAt: iptvUsersTable.expiresAt,
    playlistKey: iptvUsersTable.playlistKey, passwordHash: iptvUsersTable.passwordHash,
  }).from(iptvUsersTable).where(eq(iptvUsersTable.playlistKey, key));
  if (!active(user)) { res.sendStatus(401); return; }
  try {
    await deliverMedia(req, res, user, decryptResource(resource, user.passwordHash), url => vodResourceUrl(user, url));
  } catch { if (!res.headersSent && !res.destroyed) res.sendStatus(502); }
});

async function deliverMedia(req: Request, res: Response, user: Pick<Account, "id" | "playlistKey">, origin: string,
  childUrl: (url: string) => string, logo = false) {
  const key = user.playlistKey;
  const socketAddress = req.socket.remoteAddress || "";
  const proxyAddress = req.get("x-real-ip");
  const address = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(socketAddress) && proxyAddress && isIP(proxyAddress)
    ? proxyAddress : socketAddress;
  const device = createHash("sha256").update(address)
    .update("\0").update(req.get("user-agent") || "").digest("hex");
  const renewLease = async () => (await db.update(iptvUsersTable).set({
    deviceLeases: sql`coalesce((SELECT jsonb_object_agg(d.key, d.value)
      FROM jsonb_each_text(${iptvUsersTable.deviceLeases}) d
      WHERE d.value::bigint > extract(epoch FROM now())), '{}'::jsonb)
      || jsonb_build_object(${device}::text, floor(extract(epoch FROM now()))::bigint + 45)`,
  }).where(sql`${iptvUsersTable.id} = ${user.id} AND ${iptvUsersTable.playlistKey} = ${key}
      AND ${iptvUsersTable.enabled} AND (${iptvUsersTable.expiresAt} IS NULL OR ${iptvUsersTable.expiresAt} > now())
      AND (coalesce((${iptvUsersTable.deviceLeases} ->> ${device}::text)::bigint, 0) > extract(epoch FROM now())
        OR (SELECT count(*) FROM jsonb_each_text(${iptvUsersTable.deviceLeases}) d
            WHERE d.value::bigint > extract(epoch FROM now())) < 5)`).returning({ id: iptvUsersTable.id })).length > 0;
  if (!logo && !(await renewLease())) { res.sendStatus(403); return; }
  const renewal = logo ? undefined : setInterval(() => {
    void renewLease().then(ok => { if (!ok) res.destroy(); }).catch(() => res.destroy());
  }, 25000);
  try {
    await relayImported(res, origin, childUrl, req.get("range"), logo);
  } catch {
    if (!res.headersSent && !res.destroyed) res.sendStatus(502);
    else if (!res.writableEnded) res.destroy();
  } finally {
    clearInterval(renewal);
  }
}

export default router;
