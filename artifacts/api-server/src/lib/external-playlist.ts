interface PlaylistChannel {
  id: number;
  name: string;
  logo: string | null;
  category: string | null;
}

export function externalPlaylist(channels: PlaylistChannel[], keys: Record<string, unknown>, publicBase: string) {
  const clean = (value: string) => value.replace(/[\r\n\0]/g, " ").trim();
  const attr = (value: string) => clean(value).replace(/"/g, "'");
  const lines = ["#EXTM3U"];
  for (const channel of channels) {
    const key = keys[channel.id];
    if (typeof key !== "string" || !key) continue;
    const link = new URL("/api/live/channels/" + channel.id + "/master.m3u8", publicBase);
    link.searchParams.set("key", key);
    let metadata = "#EXTINF:-1";
    if (channel.logo) {
      try {
        const logo = new URL(channel.logo, publicBase);
        if (["https:", "http:"].includes(logo.protocol)) metadata += ` tvg-logo="${attr(logo.href)}"`;
      } catch { /* A missing or invalid logo does not prevent playback. */ }
    }
    if (channel.category) metadata += ` group-title="${attr(channel.category)}"`;
    lines.push(metadata + "," + clean(channel.name), link.href);
  }
  return lines.length > 1 ? lines.join("\n") + "\n" : null;
}
