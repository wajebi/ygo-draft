import pool from './pool.json';

// ---- 드래프트 규칙 ----
export const MAIN_ROUNDS = 8;      // 메인 덱: 8라운드
export const EXTRA_ROUNDS = 3;     // 엑스트라 덱: 3라운드
export const ROUNDS = MAIN_ROUNDS + EXTRA_ROUNDS;
export const PACK_SIZE = 5;        // 라운드마다 5장 제시
export const PICKS_PER_ROUND = 3;  // 그 중 3장을 내 덱으로 (나머지 2장은 상대 덱)
// 결과: 메인 8*5 = 40장, 엑스트라 3*5 = 15장

// ---- 시간 ----
export const DRAFT_MS = 5 * 60 * 1000;          // 드래프트 제한 시간
export const TURN_CHOOSE_MS = 30 * 1000;        // 선/후공 선택 제한 시간
export const ARCHIVE_TTL_MS = 24 * 3600 * 1000; // 종료된 방 보관 시간

export type Seat = 0 | 1;
export type Pack = number[];     // 한 라운드에 제시되는 카드 5장
export type Picks = number[];    // 팩 안에서 고른 인덱스 3개 (오름차순)
export interface Deck { main: number[]; extra: number[] }

// 선/후공이 어떻게 정해졌는가
//  choice : 먼저 끝낸 플레이어가 직접 선택
//  timeout: 먼저 끝낸 플레이어가 선택 제한 시간을 넘겨 서버가 무작위 결정
//  tie    : 두 플레이어가 같은 시각에 끝내 서버가 무작위 결정
//  late   : 두 플레이어 모두 드래프트 제한 시간을 넘겨 서버가 무작위 결정
export type TurnBy = 'choice' | 'timeout' | 'tie' | 'late';
export interface Turn { first: Seat; by: TurnBy; chooser: Seat | null }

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

// 반환: packs[플레이어][라운드] = 카드 5장
export function dealPacks(): Pack[][] {
  const packs: Pack[][] = [[], []];
  const deal = (cards: number[], rounds: number) => {
    for (let i = 0; i < rounds; i++) {
      const base = 2 * PACK_SIZE * i;
      packs[0].push(cards.slice(base, base + PACK_SIZE));
      packs[1].push(cards.slice(base + PACK_SIZE, base + 2 * PACK_SIZE));
    }
  };
  deal(sample(pool.main, 2 * PACK_SIZE * MAIN_ROUNDS), MAIN_ROUNDS);
  deal(sample(pool.extra, 2 * PACK_SIZE * EXTRA_ROUNDS), EXTRA_ROUNDS);
  return packs;
}

// 클라이언트가 보낸 선택 검증: 0~4 사이의 서로 다른 정수 3개
export function parsePicks(raw: unknown): Picks | null {
  if (!Array.isArray(raw) || raw.length !== PICKS_PER_ROUND) return null;
  if (!raw.every((x) => Number.isInteger(x) && x >= 0 && x < PACK_SIZE)) return null;
  if (new Set(raw).size !== PICKS_PER_ROUND) return null;
  return [...raw].sort((a, b) => a - b);
}

// 시간 초과 시 미선택 라운드에 적용할 무작위 선택
export function randomPicks(): Picks {
  return sample([0, 1, 2, 3, 4], PICKS_PER_ROUND).sort((a, b) => a - b);
}

// 내가 고른 3장은 내 덱, 남은 2장은 상대 덱
export function buildDecks(packs: Pack[][], picks: Picks[][]): [Deck, Deck] {
  const decks: [Deck, Deck] = [{ main: [], extra: [] }, { main: [], extra: [] }];
  for (let p = 0; p < 2; p++) {
    for (let i = 0; i < ROUNDS; i++) {
      const kept = new Set(picks[p][i]);
      const bucket = i < MAIN_ROUNDS ? 'main' : 'extra';
      packs[p][i].forEach((card, idx) => {
        decks[kept.has(idx) ? p : 1 - p][bucket].push(card);
      });
    }
  }
  for (const d of decks) { d.main.sort((a, b) => a - b); d.extra.sort((a, b) => a - b); }
  return decks;
}
