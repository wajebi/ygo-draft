import type { Env } from './env';
import { Matchmaker } from './matchmaker';
import { Room } from './room';

export { Matchmaker, Room };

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

    return new Response('not found', { status: 404 });
  },
};
