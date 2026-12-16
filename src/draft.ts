import pool from './pool.json';
import { snapshotForbidden } from './regulation';
import { isPackId, packCards, packCounts } from './packs';

// ---- 드래프트 규칙: 방마다 달라질 수 있는 값 ----
// 한 라운드: 서버가 카드 packSize장을 제시 -> 플레이어는 pickCount장을 내 덱으로, 나머지(packSize - pickCount)장은 상대 덱으로.
// 따라서 한 라운드가 끝나면 각 플레이어 덱에는 (내가 고른 pickCount + 상대가 넘긴 packSize - pickCount) = packSize장이 들어온다.
//   메인 덱 장수   = mainRounds  * packSize  (40 ~ 60장)
//   엑스트라 장수 = extraRounds * packSize  (<= 15)
export type Order = 'main' | 'extra' | 'random';
export type Kind = 'main' | 'extra';
// 카드 풀의 금제 기준. 해당 형식의 금지 카드는 서버가 제시하지 않는다. (금지 목록: regulation.ts)
//   ocg: OCG 금제 / tcg: TCG 금제 / md: 마스터 듀얼 금제 / all: 무금제 (모든 카드 허용)
//   pack: 고른 카드팩(Settings.packs)에 들어 있는 카드만 허용 (금지 카드 목록은 쓰지 않는다)
//   goat: GOAT 금제 (게이트볼, 2005.3). 당시 금지 카드와 그 이후에 나온 모든 카드가 나오지 않는다.
export type Format = 'ocg' | 'tcg' | 'md' | 'all' | 'pack' | 'goat';
export const FORMATS: readonly Format[] = ['ocg', 'tcg', 'md', 'all', 'pack', 'goat'];
export const isFormat = (v: unknown): v is Format => (FORMATS as readonly unknown[]).includes(v);
export interface Settings {
  packSize: number;     // 서버가 한 번에 제시하는 카드 수
  pickCount: number;    // 그 중 내가 고르는 카드 수
  mainRounds: number;   // 메인 덱 진행 횟수
  extraRounds: number;  // 엑스트라 덱 진행 횟수
  order: Order;         // 진행 순서: 메인 먼저 / 엑스트라 먼저 / 무작위
  timeMin: number;      // 드래프트 제한 시간(분)
  format: Format;       // 금제 기준: OCG(기본) / TCG / MD / 무금제 / PACK
  packs: string[];      // format 이 'pack' 일 때 허용할 카드팩 id (정렬·중복 제거됨). 다른 금제에서는 항상 빈 배열
}

// 방 설정의 상·하한. 클라이언트에도 그대로 내려 보낸다. (GET /api/config, 방 상태)
export const LIMITS = {
  packMin: 2, packMax: 15,
  mainDeckMin: 40, mainDeck: 60, extraDeck: 15, // 메인은 40~60장, 엑스트라는 0~15장
  timeMin: 1, timeMax: 30,
  packsMax: 50,                                    // PACK 금제에서 한 번에 고를 수 있는 카드팩 수
} as const;

// '기존' 규칙. 무작위 매칭은 항상 이 값이고, 방 만들기에서는 이 값과 다른 항목이 강조 표시된다.
export const DEFAULT_SETTINGS: Settings = {
  packSize: 5, pickCount: 3, mainRounds: 8, extraRounds: 3, order: 'main', timeMin: 5, format: 'ocg', packs: [],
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
// 금지 카드를 뺀 풀 크기 중 가장 작은 값(스냅샷 기준)으로 계산하므로 어느 형식에서도 카드가 모자라지 않는다.
// (GOAT 은 풀이 훨씬 작아(엑스트라 약 60장) 전체 상한을 끌어내리지 않도록 빼고, 아래에서 따로 검사한다. PACK 은 고른 팩에 따라 풀이 달라지므로 여기서 빼고, parseSettings 에서 고른 팩 기준으로 따로 검사한다)
const legalSize = (kind: Kind) => Math.min(...FORMATS.filter((f) => f !== 'pack' && f !== 'goat').map((f) => legalPool(snapshotForbidden(f))[kind].length));
export const maxRounds = (packSize: number) => ({
  minMain: Math.ceil(LIMITS.mainDeckMin / packSize),
  main: Math.min(Math.floor(LIMITS.mainDeck / packSize), Math.floor(legalSize('main') / (2 * packSize))),
  extra: Math.min(Math.floor(LIMITS.extraDeck / packSize), Math.floor(legalSize('extra') / (2 * packSize))),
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
  // format 은 나중에 생긴 항목이라 없는 값(기존 방, 오래된 링크)은 기본(OCG)으로 본다.
  const format = r.format === undefined ? DEFAULT_SETTINGS.format : r.format;
  if (!isFormat(format)) return null;

  // PACK: 1개 이상의 서로 다른 카드팩. 고른 팩들에서 나올 수 있는 카드가 이 방에 필요한 만큼(두 사람 몫) 있어야 한다.
  let packs: string[] = [];
  if (format === 'pack') {
    if (!Array.isArray(r.packs) || r.packs.length < 1 || r.packs.length > LIMITS.packsMax || !r.packs.every(isPackId)) return null;
    packs = [...new Set(r.packs as string[])].sort();
    const have = packCounts(packs);
    if (have.main < 2 * packSize * mainRounds || have.extra < 2 * packSize * extraRounds) return null;
  }
  if (format === 'goat') {
    const have = formatPoolSize('goat');
    if (have.main < 2 * packSize * mainRounds || have.extra < 2 * packSize * extraRounds) return null;
  }
  return { packSize, pickCount, mainRounds, extraRounds, order, timeMin, format, packs };
}

// 금제 형식별 풀 크기 (메인/엑스트라). 클라이언트의 사전 검사용으로 /api/config 에도 내려 준다.
export const formatPoolSize = (f: Format) => { const p = legalPool(snapshotForbidden(f)); return { main: p.main.length, extra: p.extra.length }; };

export const sameSettings = (a: Settings, b: Settings) =>
  a.packSize === b.packSize && a.pickCount === b.pickCount && a.mainRounds === b.mainRounds &&
  a.extraRounds === b.extraRounds && a.order === b.order && a.timeMin === b.timeMin && a.format === b.format &&
  (a.packs ?? []).join() === (b.packs ?? []).join(); // packs 는 parseSettings 가 정렬해 둔다 (예전 방에는 필드가 없다)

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

// 전체 카드 풀에서 금지 카드를 뺀 풀
// allowed 가 있으면 그 안에 있는 카드만 남긴다. (PACK 금제)
export function legalPool(forbidden: ReadonlySet<number>, allowed?: ReadonlySet<number>): { main: number[]; extra: number[] } {
  const ok = (id: number) => !forbidden.has(id) && (!allowed || allowed.has(id));
  return { main: pool.main.filter(ok), extra: pool.extra.filter(ok) };
}

// 반환: packs[플레이어][라운드] = 카드 packSize장. forbidden = 이 방의 금제 형식(s.format)에서 금지된 카드들
// (PACK 금제라면 s.packs 에 들어 있는 카드만 나온다)
export function dealPacks(s: Settings, plan: Kind[], forbidden: ReadonlySet<number>): Pack[][] {
  const legal = legalPool(forbidden, s.format === 'pack' ? packCards(s.packs ?? []) : undefined);
  const mainCards = sample(legal.main, 2 * s.packSize * s.mainRounds);
  const extraCards = sample(legal.extra, 2 * s.packSize * s.extraRounds);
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
