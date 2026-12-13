import pool from './pool.json';

export const MAIN_ROUNDS = 20;
export const EXTRA_ROUNDS = 7;
export const ROUNDS = MAIN_ROUNDS + EXTRA_ROUNDS;
export const DRAFT_MS = 5 * 60 * 1000;

export type Pair = [number, number];
export type Pick = 0 | 1;
export interface Deck { main: number[]; extra: number[] }

// 편향 없는 난수 (crypto 기반)
export function randInt(n: number): number {
  const limit = Math.floor(0x100000000 / n) * n;
  const buf = new Uint32Array(1);
  do crypto.getRandomValues(buf); while (buf[0] >= limit);
  return buf[0] % n;
}

// 비복원 추출: 앞에서부터 k개만 부분 셔플
function sample(src: number[], k: number): number[] {
  const a = src.slice();
  for (let i = 0; i < k; i++) {
    const j = i + randInt(a.length - i);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, k);
}

// 반환: pairs[플레이어][라운드] = [카드A, 카드B]
export function dealPairs(): Pair[][] {
  const pairs: Pair[][] = [[], []];
  const deal = (cards: number[], rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      pairs[0].push([cards[4 * i], cards[4 * i + 1]]);
      pairs[1].push([cards[4 * i + 2], cards[4 * i + 3]]);
    }
  };
  deal(sample(pool.main, 4 * MAIN_ROUNDS), MAIN_ROUNDS);
  deal(sample(pool.extra, 4 * EXTRA_ROUNDS), EXTRA_ROUNDS);
  return pairs;
}

// 내가 고른 카드는 내 덱, 남은 카드는 상대 덱
export function buildDecks(pairs: Pair[][], picks: Pick[][]): [Deck, Deck] {
  const decks: [Deck, Deck] = [{ main: [], extra: [] }, { main: [], extra: [] }];
  for (let p = 0; p < 2; p++) {
    for (let i = 0; i < ROUNDS; i++) {
      const pair = pairs[p][i];
      const kept = pair[picks[p][i]];
      const given = pair[1 - picks[p][i]];
      const bucket = i < MAIN_ROUNDS ? 'main' : 'extra';
      decks[p][bucket].push(kept);
      decks[1 - p][bucket].push(given);
    }
  }
  for (const d of decks) { d.main.sort((a, b) => a - b); d.extra.sort((a, b) => a - b); }
  return decks;
}
