// Smooth upstream segment bursts without adding to the total ten-second reserve.
export const TOTAL_RESERVE_SECONDS = 10;
export const SERVER_RESERVE_SECONDS = 4;
export const CLIENT_RESERVE_SECONDS = TOTAL_RESERVE_SECONDS - SERVER_RESERVE_SECONDS;

const CLOCK_JITTER_MS = 2000;
const CLOCK_SAMPLE_MAX_AGE_MS = 8000;

export function playoutPlaylist(text, now = Date.now(), latestPublishedAt, clock) {
  const headers = []; const segments = []; let block = [], ended = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (/^#EXTM3U$|^#EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE|INDEPENDENT-SEGMENTS|ALLOW-CACHE)(?::|$)/.test(line)) headers.push(line);
    else if (line === '#EXT-X-ENDLIST') ended = true;
    else {
      block.push(line);
      if (/^seg_\d+\.ts$/.test(line.trim())) {
        const duration = Number.parseFloat(block.find(l => l.startsWith('#EXTINF:'))?.slice(8));
        const start = Date.parse(block.find(l => l.startsWith('#EXT-X-PROGRAM-DATE-TIME:'))?.slice(25));
        segments.push({ lines: block, end: start + duration * 1000, duration, sequence: Number(/\d+/.exec(line)[0]) }); block = [];
      }
    }
  }
  const cutoff = now - SERVER_RESERVE_SECONDS * 1000;
  const last = segments.at(-1);
  let correction = clock?.correction ?? 0;
  const sampleAge = now - latestPublishedAt;
  const lead = last?.end - latestPublishedAt - correction;
  // A rolling playlist can contain playable history even while its live edge is
  // far ahead of the files on disk. Calibrate against a recently closed file.
  // Correct clock drift in either direction without retracting segments
  // that clients have already seen in this generation.
  if (sampleAge >= 0 && sampleAge <= CLOCK_SAMPLE_MAX_AGE_MS && Math.abs(lead) > CLOCK_JITTER_MS) {
    correction += lead;
    if (clock) clock.correction = correction;
  }
  const visible = [];
  for (const segment of segments) {
    const alreadyVisible = segment.sequence <= (clock?.visibleThrough ?? -1);
    if (!Number.isFinite(segment.end) || (!alreadyVisible && segment.end - correction > cutoff)) break;
    if (clock) clock.visibleThrough = Math.max(clock.visibleThrough ?? -1, segment.sequence);
    if (correction) {
      const time = new Date(segment.end - segment.duration * 1000 - correction).toISOString();
      visible.push({ lines: segment.lines.map(line => line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')
        ? '#EXT-X-PROGRAM-DATE-TIME:' + time : line) });
    } else visible.push(segment); }
  return headers.concat(visible.flatMap(s => s.lines), ended && visible.length === segments.length ? ['#EXT-X-ENDLIST'] : []).join('\n') + '\n';
}
