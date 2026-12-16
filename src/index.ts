import type { Env } from './env';
import { Matchmaker } from './matchmaker';
import { Room } from './room';
import { Archive } from './archive';
import { HTTP_STATUS, ROOM_ID_RE, type Fail } from './lobby';
import { DEFAULT_SETTINGS, LIMITS, maxRounds, formatPoolSize } from './draft';
import { listPacks, packCounts, isPackId } from './packs';

export { Matchmaker, Room, Archive };

const archive = (env: Env) => env.ARCHIVE.get(env.ARCHIVE.idFromName('global'));
const lobby = (env: Env) => env.MATCHMAKER.get(env.MATCHMAKER.idFromName('global'));

const NO_STORE = { 'cache-control': 'no-store' };
const fail = (code: Fail['code']): Fail => ({ ok: false, code });
const reply = (r: { ok: boolean; code?: Fail['code'] }) =>
  Response.json(r, { status: r.ok || !r.code ? 200 : HTTP_STATUS[r.code], headers: NO_STORE });

// 작은 JSON 본문만 받는다. (Content-Length 없는 요청은 거절)
async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  const len = Number(req.headers.get('content-length'));
  if (!(len >= 0 && len <= 4096)) return null;
  try {
    const v = JSON.parse(await req.text());
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}
const str = (v: unknown) => (typeof v === 'string' ? v : '');

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);

    // 매칭 대기열: wss://<host>/api/queue  ->  "join" 전송
    if (pathname === '/api/queue') {
      return env.MATCHMAKER.get(env.MATCHMAKER.idFromName('global')).fetch(req);
    }

    // ---- 방 만들기 모드 ----
    // 방 목록 (공개/비공개 모두, 초대 키 제외): GET /api/rooms
    if (pathname === '/api/rooms' && req.method === 'GET') {
      return Response.json(await lobby(env).listRooms(), { headers: NO_STORE });
    }
    // 방 설정의 기본값/상·하한: GET /api/config  (클라이언트 입력 화면용. 검증은 항상 서버가 다시 한다)
    if (pathname === '/api/config' && req.method === 'GET') {
      return Response.json({ defaults: DEFAULT_SETTINGS, limits: LIMITS, formatPools: { goat: formatPoolSize('goat') }, maxRounds: Object.fromEntries(
        Array.from({ length: LIMITS.packMax - LIMITS.packMin + 1 }, (_, i) => [LIMITS.packMin + i, maxRounds(LIMITS.packMin + i)])) },
        { headers: { 'cache-control': 'public, max-age=300' } });
    }
    // PACK 금제용 카드팩 목록: GET /api/packs  ->  [{ id, name, code, date, main, extra }]  (main/extra = 그 팩에서 나올 수 있는 카드 수)
    if (pathname === '/api/packs' && req.method === 'GET') {
      return Response.json(listPacks(), { headers: { 'cache-control': 'public, max-age=300' } });
    }
    // 고른 카드팩들에서 나올 수 있는 카드 수 (겹치는 카드는 한 장): GET /api/packs/count?ids=<id>,<id>  ->  { main, extra }
    if (pathname === '/api/packs/count' && req.method === 'GET') {
      const ids = (new URL(req.url).searchParams.get('ids') ?? '').split(',').filter(Boolean);
      if (ids.length < 1 || ids.length > LIMITS.packsMax || !ids.every(isPackId)) return reply(fail('bad_request'));
      return Response.json(packCounts(ids), { headers: { 'cache-control': 'public, max-age=300' } });
    }
    // 방 만들기: POST /api/rooms  { playerId, name, public, settings }
    if (pathname === '/api/rooms' && req.method === 'POST') {
      const b = await readJson(req);
      if (!b) return reply(fail('bad_request'));
      return reply(await lobby(env).createRoom(str(b.playerId), str(b.name), b.public === true, b.settings));
    }
    const r = pathname.match(/^\/api\/rooms\/([0-9a-f]{64})(\/join)?$/);
    if (r && ROOM_ID_RE.test(r[1])) {
      // 방 한 개 정보 (초대 링크 확인용): GET /api/rooms/<roomId>
      if (!r[2] && req.method === 'GET') {
        const room = await lobby(env).getRoom(r[1]);
        return room ? Response.json({ ok: true, room }, { headers: NO_STORE }) : reply(fail('not_found'));
      }
      // 입장: POST /api/rooms/<roomId>/join  { playerId, key? }   (비공개 방은 key 필수). 입장해도 드래프트는 방장이 시작할 때까지 대기한다.
      if (r[2] && req.method === 'POST') {
        const b = await readJson(req);
        if (!b) return reply(fail('bad_request'));
        return reply(await lobby(env).joinRoom(str(b.playerId), r[1], typeof b.key === 'string' ? b.key : null));
      }
    }

    // 방 접속: wss://<host>/api/room/<roomId>?token=<token>
    const m = pathname.match(/^\/api\/room\/([0-9a-f]{64})$/);
    if (m) return env.ROOM.get(env.ROOM.idFromString(m[1])).fetch(req);

    // 종료된 방 목록 (최근 24시간): GET /api/archive
    if (pathname === '/api/archive' && req.method === 'GET') {
      const rooms = await archive(env).list();
      return Response.json({ now: Date.now(), rooms }, { headers: { 'cache-control': 'public, max-age=10' } });
    }

    // 종료된 방 상세 (양쪽 덱 + 선·후공): GET /api/archive/<roomId>
    const a = pathname.match(/^\/api\/archive\/([0-9a-f]{64})$/);
    if (a && req.method === 'GET') {
      const room = await archive(env).get(a[1]);
      if (!room) return new Response('not found', { status: 404 });
      return Response.json(room, { headers: { 'cache-control': 'public, max-age=60' } });
    }

    if (pathname.startsWith('/api/')) return reply(fail('not_found'));
    return new Response('not found', { status: 404 });
  },
};
