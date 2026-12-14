import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { ROUNDS, MAIN_ROUNDS, DRAFT_MS, dealPairs, randInt, buildDecks, type Pair, type Pick } from './draft';

interface State {
  phase: 'drafting' | 'done';
  tokens: [string, string];      // 플레이어별 세션 토큰 (재접속 키)
  deadline: number;              // 선택 마감 시각 (ms)
  pairs: Pair[][];               // pairs[p][round] : p에게만 보여줄 카드 쌍
  picks: (Pick | null)[][];      // picks[p][round] : 서버에만 존재, 종료 전엔 본인에게만 전달
}

const count = (a: (Pick | null)[]) => a.filter((x) => x !== null).length;

export class Room extends DurableObject<Env> {
  private s: State | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => { this.s = await ctx.storage.get<State>('s'); });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private save() { return this.ctx.storage.put('s', this.s); }

  // Matchmaker가 RPC로 호출
  async init(tokens: [string, string]) {
    this.s = {
      phase: 'drafting', tokens, deadline: Date.now() + DRAFT_MS, pairs: dealPairs(),
      picks: [Array(ROUNDS).fill(null), Array(ROUNDS).fill(null)],
    };
    await this.save();
    await this.ctx.storage.setAlarm(this.s.deadline);
  }

  async fetch(req: Request) {
    const s = this.s;
    if (!s) return new Response('no room', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });

    const token = new URL(req.url).searchParams.get('token');
    const p = token ? s.tokens.indexOf(token) : -1;
    if (p < 0) return new Response('forbidden', { status: 403 });

    for (const old of this.ctx.getWebSockets(String(p))) old.close(4000, 'replaced'); // 다중 탭 방지
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [String(p)]);
    server.send(JSON.stringify(this.snapshot(p)));
    this.sendTo(1 - p, { type: 'presence', online: true });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const s = this.s;
    if (!s || s.phase !== 'drafting' || typeof raw !== 'string' || Date.now() > s.deadline) return;
    const p = Number(this.ctx.getTags(ws)[0]);

    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m?.type !== 'pick' || m.round !== count(s.picks[p])) return; // 현재 라운드만 선택 가능 (순서 강제)
    if (m.choice !== 0 && m.choice !== 1) return;

    const round: number = m.round;
    s.picks[p][round] = m.choice;
    await this.save();
    // 다음 쌍은 이 시점에야 처음 본인에게만 전달된다. (선택 전에는 누구에게도 공개되지 않음)
    const next = round + 1 < ROUNDS ? s.pairs[p][round + 1] : null;
    this.sendTo(p, { type: 'picked', round, choice: m.choice, next });
    this.sendTo(1 - p, { type: 'progress', done: count(s.picks[p]) }); // 개수만 공개, 카드 정보 없음

    if (s.picks.every((a) => count(a) === ROUNDS)) await this.finalize();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code === 1005 ? 1000 : code, reason); } catch {}
    this.afterDisconnect(ws);
  }
  async webSocketError(ws: WebSocket) { this.afterDisconnect(ws); }

  private afterDisconnect(ws: WebSocket) {
    const p = Number(this.ctx.getTags(ws)[0]);
    if (!this.isOnline(p)) this.sendTo(1 - p, { type: 'presence', online: false });
  }

  // 마감 시각 -> 미선택분 자동 선택 / 종료 24시간 후 -> 방 삭제
  async alarm() {
    if (!this.s) return;
    if (this.s.phase === 'drafting') return this.finalize();
    for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'room expired'); } catch {}
    await this.ctx.storage.deleteAll();
    this.s = undefined;
  }

  private async finalize() {
    const s = this.s!;
    if (s.phase === 'done') return;
    for (const picks of s.picks)
      for (let i = 0; i < ROUNDS; i++) if (picks[i] === null) picks[i] = randInt(2) as Pick;
    s.phase = 'done';
    await this.save();
    await this.ctx.storage.setAlarm(Date.now() + 24 * 3600 * 1000);
    for (const p of [0, 1]) this.sendTo(p, this.snapshot(p));
  }

  // 플레이어 p에게 보내도 되는 정보만 담는다. (상대 pairs/picks는 절대 포함하지 않음)
  private snapshot(p: number) {
    const s = this.s!;
    const mine = count(s.picks[p]);
    const revealed = s.phase === 'done' ? ROUNDS : Math.min(mine + 1, ROUNDS); // 이미 고른 라운드 + 현재 라운드
    const snap: Record<string, unknown> = {
      type: 'state', phase: s.phase, now: Date.now(), deadline: s.deadline,
      rounds: ROUNDS, mainRounds: MAIN_ROUNDS,
      pairs: s.pairs[p].slice(0, revealed), picks: s.picks[p],
      opponentOnline: this.isOnline(1 - p), opponentDone: count(s.picks[1 - p]),
    };
    if (s.phase === 'done') {
      const d = buildDecks(s.pairs, s.picks as Pick[][]);
      snap.result = { me: d[p], opponent: d[1 - p] };
    }
    return snap;
  }

  private isOnline(p: number) {
    return this.ctx.getWebSockets(String(p)).some((w) => w.readyState === WebSocket.OPEN);
  }

  private sendTo(p: number, msg: unknown) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets(String(p))) try { ws.send(data); } catch {}
  }
}
