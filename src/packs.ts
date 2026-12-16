import data from './packs.json';
import pool from './pool.json';

// PACK 금제용 카드팩 데이터. src/packs.json 은 npm run build:packs 로 만든다. (scripts/build-packs.mjs)
//   sets[].cards = 그 팩에 들어 있는 카드(konami_id) 중 드래프트 카드 풀에 있는 것
// 팩 id 는 팩 이름의 해시라서 다시 빌드해도 바뀌지 않는다.

interface PackSet { id: string; name: string; code: string; date: string; cards: number[] }
const SETS = (data as { sets: PackSet[] }).sets;
const BY_ID = new Map(SETS.map((s) => [s.id, s]));

export const PACK_ID_RE = /^[0-9a-z]{6}$/;
export const hasPacks = () => SETS.length > 0;
export const isPackId = (v: unknown): v is string => typeof v === 'string' && BY_ID.has(v);

const EXTRA = new Set(pool.extra);

export interface PackInfo { id: string; name: string; code: string; date: string; main: number; extra: number }
export interface PackCounts { main: number; extra: number }

let listCache: PackInfo[] | undefined;
// 클라이언트의 카드팩 선택 목록 (카드 번호는 보내지 않는다)
export function listPacks(): PackInfo[] {
  return (listCache ??= SETS.map((s) => {
    const extra = s.cards.filter((id) => EXTRA.has(id)).length;
    return { id: s.id, name: s.name, code: s.code, date: s.date, main: s.cards.length - extra, extra };
  }));
}

// 고른 팩들에 들어 있는 카드의 합집합 (konami_id)
export function packCards(ids: readonly string[]): Set<number> {
  const out = new Set<number>();
  for (const id of ids) for (const c of BY_ID.get(id)?.cards ?? []) out.add(c);
  return out;
}

// 고른 팩에서 나올 수 있는 메인/엑스트라 카드 수 (여러 팩에 중복된 카드는 한 장으로 센다)
export function packCounts(ids: readonly string[]): PackCounts {
  let main = 0, extra = 0;
  for (const c of packCards(ids)) EXTRA.has(c) ? extra++ : main++;
  return { main, extra };
}
