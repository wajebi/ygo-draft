import snapshot from './regulation.json';
import type { Format } from './draft';
import goat from './goat.json';
import pool from './pool.json';

// 금제(제한 목록) 데이터: 금지(0장) 카드만 뽑아서 쓴다. 제한/준제한 카드는 드래프트에서 한 번에 한 장씩만 나오므로
// (카드 풀은 카드마다 한 장) 어느 쪽이든 덱이 금제 수량을 넘을 수 없다.
//
// 형식별 출처: https://github.com/DawnbrandBots/yaml-yugi-limit-regulation  { date, regulation: { "<konami_id>": 0|1|2 } }
//   ocg -> /ocg, tcg -> /tcg, md -> /master-duel (마스터 듀얼), all -> 무금제 (받아올 데이터 없음)
// 1) 평소에는 위 API 에서 최신본을 받아 쓴다. (isolate 메모리에 1시간 캐시)
// 2) 받지 못하거나 데이터가 이상하면 배포에 포함된 스냅샷(src/regulation.json, npm run build:regulation)을 쓴다.

const API = 'https://dawnbrandbots.github.io/yaml-yugi-limit-regulation';
const TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 3000;

// API 경로. null 이면 금지 카드가 없는 형식(무금제)이다.
const SOURCE: Record<Format, string | null> = { ocg: 'ocg', tcg: 'tcg', md: 'master-duel', all: null, pack: null, goat: null };

const NONE: ReadonlySet<number> = new Set();
type Snapshotted = Exclude<Format, 'all' | 'pack' | 'goat'>; // pack 은 금지 카드 대신 '허용할 팩'을 쓴다 (packs.ts)
const snapshots = snapshot as Record<Snapshotted, { date: string; forbidden: number[] }>;

// GOAT(게이트볼 2005.3): 당시 금지 카드 + 기준 카드(고고한 격투가) 이후에 나온 모든 카드. 고정된 과거 금제라 받아올 데이터 없이 번들된 값만 쓴다. (scripts/build-goat.mjs)
let goatSet: ReadonlySet<number> | undefined;
const goatForbidden = (): ReadonlySet<number> =>
  (goatSet ??= new Set([...goat.banned, ...pool.main.filter((id) => id > goat.cutoff), ...pool.extra.filter((id) => id > goat.cutoff)]));

export const snapshotForbidden = (f: Format): ReadonlySet<number> =>
  f === 'all' || f === 'pack' ? NONE : f === 'goat' ? goatForbidden() : new Set(snapshots[f].forbidden);

const cache = new Map<Format, { set: ReadonlySet<number>; at: number }>();

async function fetchForbidden(format: Snapshotted, path: string): Promise<ReadonlySet<number>> {
  const res = await fetch(`${API}/${path}/current.vector.json`, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cf: { cacheTtl: TTL_MS / 1000, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { date?: unknown; regulation?: Record<string, unknown> };
  if (typeof body.date !== 'string' || !body.regulation || typeof body.regulation !== 'object') throw new Error('bad shape');
  const ids = Object.entries(body.regulation).filter(([, v]) => v === 0).map(([k]) => Number(k));
  if (!ids.every((n) => Number.isInteger(n) && n > 0)) throw new Error('bad ids');
  // 금지 목록이 갑자기 절반 아래로 줄었다면 데이터 이상으로 보고 쓰지 않는다. (금제 없는 풀로 열리는 사고 방지)
  if (ids.length < snapshots[format].forbidden.length / 2) throw new Error(`suspicious (${ids.length})`);
  return new Set(ids);
}

// 이 형식의 현재 금지 카드 집합 (konami_id). 절대 실패하지 않는다.
export async function loadForbidden(format: Format): Promise<ReadonlySet<number>> {
  const path = SOURCE[format];
  if (format === 'goat') return goatForbidden();
  if (path === null || format === 'all' || format === 'pack') return NONE; // 무금제: 모든 카드가 나온다

  const hit = cache.get(format);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.set;
  try {
    const set = await fetchForbidden(format, path);
    cache.set(format, { set, at: Date.now() });
    return set;
  } catch (e) {
    console.error(`regulation fetch failed (${format}); using bundled snapshot`, e);
    const set = hit?.set ?? snapshotForbidden(format); // 이전에 받아 둔 최신본이 있으면 그것을, 없으면 스냅샷을
    cache.set(format, { set, at: Date.now() - TTL_MS + 60 * 1000 }); // 실패 시 1분 뒤 다시 시도
    return set;
  }
}
