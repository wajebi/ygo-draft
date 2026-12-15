// 방 만들기(로비) 공용 상수 / 타입 / 헬퍼
import type { Settings } from './draft';

export const ROOM_NAME_MAX = 30;               // 방 이름 최대 글자 수
export const WAIT_MAX_MS = 60 * 60 * 1000;     // 상대를 기다리는(또는 시작을 기다리는) 방의 최대 유지 시간
export const WAIT_GRACE_MS = 90 * 1000;        // 대기 중 접속이 끊긴 뒤 방을 닫거나(방장; 로비에서는 상대에게 방장 권한 이양) 자리를 비우기(상대)까지의 유예 시간
export const LOBBY_SLACK_MS = 60 * 1000;       // Room 쪽 만료보다 로비 기록을 조금 더 늦게 정리 (안전 여유)
export const MAX_WAITING_ROOMS = 200;          // 동시에 열려 있는 대기 방 수 상한 (목록 도배 방지)
export const LIST_LIMIT = 100;

export const ROOM_ID_RE = /^[0-9a-f]{64}$/;
const PLAYER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ---- 결과 타입 (Worker <-> Durable Object RPC 및 HTTP 응답 공용) ----
export type LobbyError =
  | 'bad_request'      // 요청 형식 오류
  | 'bad_name'         // 방 이름이 비었거나 형식 오류
  | 'already_in_room'  // 이미 다른 방(또는 매칭 대기열)에 참여 중
  | 'not_found'        // 없는 방 / 이미 닫힌 방
  | 'in_progress'      // 이미 상대가 입장했거나 드래프트가 진행 중
  | 'bad_settings'     // 방 설정이 규칙에 어긋남
  | 'forbidden'        // 비공개 방인데 초대 키가 없거나 틀림
  | 'too_many_rooms'   // 열린 방이 너무 많음
  | 'server';          // 내부 오류

export interface Fail {
  ok: false;
  code: LobbyError;
  kind?: 'queue' | 'room';  // already_in_room 일 때: 어디에 참여 중인가
  roomId?: string;          // already_in_room(room) 일 때: 내가 속한 방 (본인 것이므로 노출해도 안전)
  roomName?: string;
}
export type CreateResult = { ok: true; roomId: string; token: string; inviteKey: string | null } | Fail;
export type JoinResult = { ok: true; roomId: string; token: string } | Fail;

export interface RoomInfo {
  id: string;
  name: string;
  isPublic: boolean;
  status: 'waiting' | 'lobby' | 'drafting';   // waiting: 상대 대기 중 / lobby: 상대가 입장, 방장의 시작 대기 / drafting: 진행 중
  createdAt: number;
  settings: Settings;
}

export const HTTP_STATUS: Record<LobbyError, number> = {
  bad_request: 400, bad_name: 400, bad_settings: 400, already_in_room: 409, not_found: 404,
  in_progress: 409, forbidden: 403, too_many_rooms: 503, server: 500,
};

// ---- 입력 검증 ----
export function parsePlayerId(raw: unknown): string | null {
  return typeof raw === 'string' && PLAYER_ID_RE.test(raw) ? raw : null;
}

// 제어문자/보이지 않는 문자 제거, 공백 정리, 글자 수 제한. 비면 null.
export function cleanRoomName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\u2060\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const name = [...s].slice(0, ROOM_NAME_MAX).join('').trim(); // 코드포인트 단위로 자름 (이모지 깨짐 방지)
  return name || null;
}

// 비공개 방 초대 키: 128비트 난수 (hex 32자)
export function newInviteKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// 길이가 같을 때 상수 시간 비교
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
