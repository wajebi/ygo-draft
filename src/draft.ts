import pool from './pool.json';

// ---- 드래프트 규칙: 방마다 달라질 수 있는 값 ----
// 한 라운드: 서버가 카드 packSize장을 제시 -> 플레이어는 pickCount장을 내 덱으로, 나머지(packSize - pickCount)장은 상대 덱으로.
// 따라서 한 라운드가 끝나면 각 플레이어 덱에는 (내가 고른 pickCount + 상대가 넘긴 packSize - pickCount) = packSize장이 들어온다.
//   메인 덱 장수   = mainRounds  * packSize  (40 ~ 60장)
//   엑스트라 장수 = extraRounds * packSize  (<= 15)
export type Order = 'main' | 'extra' | 'random';
export type Kind = 'main' | 'extra';
export interface Settings {
  packSize: number;     // 서버가 한 번에 제시하는 카드 수
  pickCount: number;    // 그 중 내가 고르는 카드 수
  mainRounds: number;   // 메인 덱 진행 횟수
  extraRounds: number;  // 엑스트라 덱 진행 횟수
  order: Order;         // 진행 순서: 메인 먼저 / 엑스트라 먼저 / 무작위
  timeMin: number;      // 드래프트 제한 시간(분)
}

// 방 설정의 상·하한. 클라이언트에도 그대로 내려 보낸다. (GET /api/config, 방 상태)
export const LIMITS = {
  packMin: 2, packMax: 15,
  mainDeckMin: 40, mainDeck: 60, extraDeck: 15, // 메인은 40~60장, 엑스트라는 0~15장
  timeMin: 1, timeMax: 30,
} as const;

// '기존' 규칙. 무작위 매칭은 항상 이 값이고, 방 만들기에서는 이 값과 다른 항목이 강조 표시된다.
export const DEFAULT_SETTINGS: Settings = {
  packSize: 5, pickCount: 3, mainRounds: 8, extraRounds: 3, order: 'main', timeMin: 5,
};

// ---- 시간 ----
export const TURN_CHOOSE_MS = 30 * 1000;        // 선/후공 선택 제한 시간
export const ARCHIVE_TTL_MS = 24 * 3600 * 1000; // 종료된 방 보관 시간
export const draftMs = (s: Settings) => s.timeMin * 60 * 1000;

export type Seat = 0 | 1;
export type Pack = number[];     // 한 라운드에 제시되는 카드들
export type Picks = number[];    // 팩 안에서 고른 인덱스들 (오름차순)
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

// ---- 설정 검증 ----
const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

// 진행 횟수의 범위: 메인은 40장 이상 60장 이하, 엑스트라는 15장 이하가 되도록 packSize 로 나눈 값
// (packSize 가 2~15 이면 40~60 사이에 packSize 의 배수가 항상 존재한다)
export const maxRounds = (packSize: number) => ({
  minMain: Math.ceil(LIMITS.mainDeckMin / packSize),
  main: Math.min(Math.floor(LIMITS.mainDeck / packSize), Math.floor(pool.main.length / (2 * packSize))),
  extra: Math.min(Math.floor(LIMITS.extraDeck / packSize), Math.floor(pool.extra.length / (2 * packSize))),
});

// 클라이언트가 보낸 설정을 검증한다. 하나라도 어긋나면 null. (서버가 항상 다시 검사하므로 UI 검증은 편의용)
export function parseSettings(raw: unknown): Settings | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const { packSize, pickCount, mainRounds, extraRounds, timeMin, order } = r;
  if (!isInt(packSize) || !isInt(pickCount) || !isInt(mainRounds) || !isInt(extraRounds) || !isInt(timeMin)) return null;
  if (order !== 'main' && order !== 'extra' && order !== 'random') return null;
  if (packSize < LIMITS.packMin || packSize > LIMITS.packMax) return null;
  if (pickCount < 1 || pickCount >= packSize) return null; // 전부 가져가거나(선택이 없음) 하나도 안 가져가는 설정은 의미가 없다
  const max = maxRounds(packSize);
  if (mainRounds < max.minMain || mainRounds > max.main) return null; // 메인 덱은 40장 미만이거나 60장 초과 불가
  if (extraRounds < 0 || extraRounds > max.extra) return null;    // 엑스트라 덱 15장 초과 불가
  if (timeMin < LIMITS.timeMin || timeMin > LIMITS.timeMax) return null;
  return { packSize, pickCount, mainRounds, extraRounds, order, timeMin };
}

export const sameSettings = (a: Settings, b: Settings) =>
  a.packSize === b.packSize && a.pickCount === b.pickCount && a.mainRounds === b.mainRounds &&
  a.extraRounds === b.extraRounds && a.order === b.order && a.timeMin === b.timeMin;

// ---- 진행 순서 ----
// plan[i] = i번째 라운드가 메인('main')인지 엑스트라('extra')인지. 두 플레이어가 같은 순서를 따른다.
export function makePlan(s: Settings): Kind[] {
  const main: Kind[] = Array(s.mainRounds).fill('main');
  const extra: Kind[] = Array(s.extraRounds).fill('extra');
  if (s.order === 'main') return [...main, ...extra];
  if (s.order === 'extra') return [...extra, ...main];
  const all = [...main, ...extra]; // 무작위: 메인/엑스트라 라운드를 섞는다 (Fisher-Yates)
  for (let i = all.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [all[i], all[j]] = [all[j], all[i]];
  }
  return all;
}

// 설정이 없던 시절(기존 방)의 순서: 메인 먼저
export const defaultPlan = () => makePlan(DEFAULT_SETTINGS);

// 반환: packs[플레이어][라운드] = 카드 packSize장
export function dealPacks(s: Settings, plan: Kind[]): Pack[][] {
  const mainCards = sample(pool.main, 2 * s.packSize * s.mainRounds);
  const extraCards = sample(pool.extra, 2 * s.packSize * s.extraRounds);
  const packs: Pack[][] = [[], []];
  let mi = 0, ei = 0;
  for (const kind of plan) {
    const src = kind === 'main' ? mainCards : extraCards;
    const base = 2 * s.packSize * (kind === 'main' ? mi++ : ei++);
    packs[0].push(src.slice(base, base + s.packSize));
    packs[1].push(src.slice(base + s.packSize, base + 2 * s.packSize));
  }
  return packs;
}

// 클라이언트가 보낸 선택 검증: 0 ~ packSize-1 사이의 서로 다른 정수 pickCount개
export function parsePicks(raw: unknown, s: Settings): Picks | null {
  if (!Array.isArray(raw) || raw.length !== s.pickCount) return null;
  if (!raw.every((x) => Number.isInteger(x) && x >= 0 && x < s.packSize)) return null;
  if (new Set(raw).size !== s.pickCount) return null;
  return [...raw].sort((a, b) => a - b);
}

// 시간 초과 시 미선택 라운드에 적용할 무작위 선택
export function randomPicks(s: Settings): Picks {
  return sample(Array.from({ length: s.packSize }, (_, i) => i), s.pickCount).sort((a, b) => a - b);
}

// 내가 고른 카드는 내 덱, 남은 카드는 상대 덱
export function buildDecks(packs: Pack[][], picks: Picks[][], plan: Kind[]): [Deck, Deck] {
  const decks: [Deck, Deck] = [{ main: [], extra: [] }, { main: [], extra: [] }];
  for (let p = 0; p < 2; p++) {
    for (let i = 0; i < plan.length; i++) {
      const kept = new Set(picks[p][i]);
      packs[p][i].forEach((card, idx) => {
        decks[kept.has(idx) ? p : 1 - p][plan[i]].push(card);
      });
    }
  }
  for (const d of decks) { d.main.sort((a, b) => a - b); d.extra.sort((a, b) => a - b); }
  return decks;
}
