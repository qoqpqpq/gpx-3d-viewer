import type { Track } from './types';
import { assessDifficulty } from './difficulty';

export interface AssistantRouteContext {
  name?: string;
  distance?: number;      // km
  ascent?: number;        // m
  descent?: number;       // m
  maxElevation?: number;  // m
  difficulty?: string;
  estimatedHours?: number;
  waypoints?: string[];
}

// R-201: whitelist local route stats for the assistant. No raw points or provider data
// leave the browser; only derived, presentational statistics are sent to the server.
export function buildAssistantContext(track: Track): AssistantRouteContext {
  const diff = assessDifficulty({ distance: track.stats.distance, ascent: track.stats.ascent ?? 0 });
  return {
    name: track.name,
    distance: Math.round(track.stats.distance / 10) / 100,
    ascent: track.stats.ascent == null ? undefined : Math.round(track.stats.ascent),
    descent: track.stats.descent == null ? undefined : Math.round(track.stats.descent),
    maxElevation: track.stats.max == null ? undefined : Math.round(track.stats.max),
    difficulty: diff.label,
    estimatedHours: diff.estimatedHours,
    waypoints: track.waypoints.map((w) => w.name).filter(Boolean).slice(0, 20),
  };
}

// POST the question + route context to the backend assistant endpoint.
export async function askAssistant(context: AssistantRouteContext, question: string): Promise<string> {
  const response = await fetch('/api/assistant', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ question, route: context }),
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    if (response.status === 503) throw new Error('路线助手尚未配置（缺少模型密钥）。');
    if (response.status === 429) throw new Error('请求太频繁，请稍后再试。');
    if (response.status === 502) throw new Error('模型暂时不可用，请稍后再试。');
    throw new Error(`助手请求失败（${response.status}）。`);
  }
  const data = (await response.json()) as { answer?: string };
  if (!data.answer) throw new Error('模型未返回有效回答。');
  return data.answer;
}
