import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';

// 전역 싱글턴. 대기 중인 소켓 1개를 보관하다가 두 번째가 오면 방을 만든다.
export class Matchmaker extends DurableObject<Env> {
  async fetch(req: Request) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (raw !== 'join' || ws.deserializeAttachment()?.waiting) return;

    const other = this.ctx.getWebSockets().find(
      (s) => s !== ws && s.readyState === WebSocket.OPEN && s.deserializeAttachment()?.waiting,
    );
    if (!other) {
      ws.serializeAttachment({ waiting: true });
      ws.send(JSON.stringify({ type: 'queued' }));
      return;
    }

    other.serializeAttachment({ waiting: false }); // await 전에 먼저 표시 (중복 매칭 방지)
    const id = this.env.ROOM.newUniqueId();
    const tokens: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
    await this.env.ROOM.get(id).init(tokens);

    [ws, other].forEach((s, i) => {
      s.send(JSON.stringify({ type: 'matched', roomId: id.toString(), token: tokens[i] }));
      s.close(1000, 'matched');
    });
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 ? 1000 : code); } catch {}
  }
}
