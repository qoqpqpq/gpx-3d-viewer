import { it, expect, vi } from 'vitest';
import { buildAssistantContext, askAssistant } from '../src/core/assistant';
import type { Track } from '../src/core/types';

const track: Track = {
  schemaVersion: 1, id: 't1', name: '白云山环线', filename: 'a.gpx', importedAt: 1, kind: 'track',
  segments: [[{ lat: 23, lon: 113, distance: 0, index: 0, segment: 0 }, { lat: 23.01, lon: 113.01, ele: 250, distance: 8400, index: 1, segment: 0 }]],
  waypoints: [{ name: '起点', lat: 23, lon: 113 }, { name: '顶', lat: 23.05, lon: 113.05, ele: 250 }],
  stats: { distance: 8400, ascent: 320, descent: 320, min: 50, max: 250, duration: 9000000, count: 2, elevationCount: 2 },
  warnings: [],
};

it('builds a whitelisted route context (km distance, meters, difficulty, waypoints)', () => {
  const context = buildAssistantContext(track);
  expect(context.distance).toBe(8.4);
  expect(context.ascent).toBe(320);
  expect(context.descent).toBe(320);
  expect(context.maxElevation).toBe(250);
  expect(context.name).toBe('白云山环线');
  expect(typeof context.difficulty).toBe('string');
  expect(context.difficulty!.length).toBeGreaterThan(0);
  expect(context.estimatedHours).toBeGreaterThan(0);
  expect(context.waypoints).toEqual(['起点', '顶']);
});

it('omits elevation fields when the track has no elevation data', () => {
  const noElevation = { ...track, waypoints: [], stats: { ...track.stats, ascent: null, descent: null, min: null, max: null, elevationCount: 0 } };
  const context = buildAssistantContext(noElevation);
  expect(context.ascent).toBeUndefined();
  expect(context.descent).toBeUndefined();
  expect(context.maxElevation).toBeUndefined();
  expect(context.waypoints).toEqual([]);
});

it('posts the question with route context and returns the answer', async () => {
  const calls: { url: string; opts: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, opts: RequestInit) => {
    calls.push({ url, opts });
    return new Response(JSON.stringify({ answer: '约 3 小时，难度轻松。', model: 'deepseek-chat', usage: { total_tokens: 10 } }), { headers: { 'content-type': 'application/json' } });
  });
  const answer = await askAssistant(buildAssistantContext(track), '这条路线需要多久？');
  expect(answer).toBe('约 3 小时，难度轻松。');
  expect(calls[0].url).toBe('/api/assistant');
  const body = JSON.parse(calls[0].opts.body as string);
  expect(body.question).toBe('这条路线需要多久？');
  expect(body.route.distance).toBe(8.4);
  expect(calls[0].opts.headers).toMatchObject({ 'Content-Type': 'application/json' });
});

it('surfaces a configured failure instead of a raw status', async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error: 'assistant_not_configured' }), { status: 503 }));
  await expect(askAssistant({ name: 'x' }, 'hi')).rejects.toThrow(/尚未配置/);
});
