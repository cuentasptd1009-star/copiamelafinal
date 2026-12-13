import { boolean, integer, jsonb, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export type IptvImportedChannel = { name: string; category: string; logo: string; epg: string; url: string };

export type IptvProvider = { directPlayback?: boolean; server: string; username: string; password: string };

export const iptvUsersTable = pgTable("iptv_users", {
  id: serial("id").primaryKey(),
  username: text("username").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  playlistKey: text("playlist_key").notNull().unique(),
  channelIds: integer("channel_ids").array().notNull(),
  importedChannels: jsonb("imported_channels").$type<IptvImportedChannel[]>().notNull().default([]),
  sharedM3u: boolean("shared_m3u").notNull().default(false),
  provider: jsonb("provider").$type<IptvProvider>(),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  deviceLeases: jsonb("device_leases").$type<Record<string, number>>().notNull().default({}),
  enabled: boolean("enabled").notNull().default(true),
});

export type IptvSharedEntry = IptvImportedChannel & { position: number };

export const iptvSharedPlaylistTable = pgTable("iptv_shared_playlist", {
  id: integer("id").primaryKey(),
  filename: text("filename").notNull(),
  nextIndex: integer("next_index").notNull(),
  channels: jsonb("channels").$type<Record<string, IptvSharedEntry>>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});
