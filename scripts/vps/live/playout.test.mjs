import test from 'node:test';
import assert from 'node:assert/strict';
import { playoutPlaylist } from './playout.mjs';

const start=Date.parse('2026-01-01T00:00:00Z');
const playlist=(first=50)=>'#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:'+first+'\n'+Array.from({length:4},(_,i)=>`#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:${new Date(start+i*2000).toISOString()}\nseg_${String(first+i).padStart(8,'0')}.ts\n`).join('')+'#EXT-X-ENDLIST\n';

test('a burst of cached segments becomes visible on the reserved playout clock',()=>{
 const text=playlist();
 assert.equal((playoutPlaylist(text,start+5999).match(/^seg_/gm)||[]).length,0);
 assert.equal((playoutPlaylist(text,start+6000).match(/^seg_/gm)||[]).length,1);
 assert.equal((playoutPlaylist(text,start+8000).match(/^seg_/gm)||[]).length,2);
 assert.equal((playoutPlaylist(text,start+10000).match(/^seg_/gm)||[]).length,3);
 assert.ok(!playoutPlaylist(text,start+10000).includes('#EXT-X-ENDLIST'));
 const complete=playoutPlaylist(text,start+12000);
 assert.equal((complete.match(/^seg_/gm)||[]).length,4);
 assert.ok(complete.includes('#EXT-X-ENDLIST'));
 assert.ok(complete.includes('#EXT-X-MEDIA-SEQUENCE:50'));
});

test('a playlist clock hours ahead still keeps the actual server reserve', () => {
  const source = playlist().replace(/2026-01-01T00:/g, '2026-01-01T03:');
  assert.doesNotMatch(playoutPlaylist(source, start + 8000), /^seg_/m);
  const corrected = playoutPlaylist(source, start + 8000, start + 8000);
  assert.equal((corrected.match(/^seg_/gm) || []).length, 2);
  assert.match(corrected, /2026-01-01T00:00:00\.000Z/);
  assert.doesNotMatch(corrected, /seg_00000052/);
  assert.equal(playoutPlaylist(playlist(), start + 8000, start + 8000), playoutPlaylist(playlist(), start + 8000));
});

test('a rolling playlist slightly ahead of the reserve uses file publication time', () => {
  const source = playlist().replace(/T00:00:0([0246])/g, 'T00:00:2$1');
  assert.doesNotMatch(playoutPlaylist(source, start + 8000), /^seg_/m);
  const corrected = playoutPlaylist(source, start + 8000, start + 8000);
  assert.deepEqual(corrected.match(/^seg_.*$/gm), ['seg_00000050.ts', 'seg_00000051.ts']);
});

test('corrects the live edge while a long window still has playable history', () => {
  const windows = Array.from({ length: 14 }, (_, i) =>
    `#EXTINF:2,\n#EXT-X-PROGRAM-DATE-TIME:${new Date(start + i * 2000).toISOString()}\nseg_${50 + i}.ts\n`);
  const text = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:50\n' + windows.join('');
  const now = start + 12000;
  assert.match(playoutPlaylist(text, now), /seg_53\.ts/);
  assert.doesNotMatch(playoutPlaylist(text, now), /seg_54\.ts/);
  const clock = { correction: 0 };
  const adjusted = playoutPlaylist(text, now, now, clock);
  assert.equal(clock.correction, 16000);
  assert.match(adjusted, /seg_61\.ts/);
  assert.doesNotMatch(adjusted, /seg_62\.ts/);
  // A later wall-clock sample cannot retract already published media.
  const later = playoutPlaylist(text, now + 1000, now + 1000, clock);
  assert.match(later, /seg_61\.ts/);
  assert.equal(clock.correction, 16000);
  const recovered = playoutPlaylist(text, now + 5000, now + 5000, clock);
  assert.equal(clock.correction, 11000);
  assert.match(recovered, /seg_61\.ts/);
  assert.doesNotMatch(recovered, /seg_62\.ts/);
});

test('does not calibrate against a stopped source or ordinary timestamp jitter', () => {
  const text = playlist();
  const clock = { correction: 0 };
  playoutPlaylist(text, start + 8000, start + 6500, clock);
  assert.equal(clock.correction, 0);
  const shifted = text.replace(/2026-01-01T00:/g, '2026-01-01T03:');
  const stoppedClock = { correction: 0 };
  assert.doesNotMatch(playoutPlaylist(shifted, start + 16001, start + 8000, stoppedClock), /^seg_/m);
  assert.equal(stoppedClock.correction, 0);
});
