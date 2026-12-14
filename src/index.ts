import type { Env } from './env';
import { Matchmaker } from './matchmaker';
import { Room } from './room';
import { Archive } from './archive';

export { Matchmaker, Room, Archive };

const archive = (env: Env) => env.ARCHIVE.get(env.ARCHIVE.idFromName('global'));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);

    // 매칭 대기열: wss://<host>/api/queue  ->  "join" 전송
    if (pathname === '/api/queue') {
      return env.MATCHMAKER.get(env.MATCHMAKER.idFromName('global')).fetch(req);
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

    return new Response('not found', { status: 404 });
  },
};
