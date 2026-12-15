import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import {
  ROUNDS, MAIN_ROUNDS, PACK_SIZE, PICKS_PER_ROUND, DRAFT_MS, TURN_CHOOSE_MS, ARCHIVE_TTL_MS,
  dealPacks, randInt, randomPicks, parsePicks, buildDecks,
  type Pack, type Picks, type Seat, type Turn, type TurnBy,
} from './draft';
import { WAIT_GRACE_MS, WAIT_MAX_MS } from './lobby';

const STATE_VERSION = 3; // 새 필드는 모두 선택값이라 v3 상태와 호환된다. (진행 중이던 방을 폐기하지 않는다)

// ---- 채팅 (드래프트 종료 후, 방이 유지되는 동안) ----
const CHAT_MAX_LEN = 200;     // 메시지 최대 길이
const CHAT_MAX_MSGS = 200;    // 방에 보관하는 최대 메시지 수 (오래된 것부터 삭제)
const CHAT_MIN_GAP_MS = 500;  // 같은 플레이어의 연속 전송 최소 간격

interface State {
  v: number;
  // waiting: 방장이 상대를 기다리는 중 ('방 만들기' 전용) / drafting: 카드 선택 중
  // choosing: 먼저 끝낸 플레이어가 선·후공 선택 중 / done: 종료
  phase: 'waiting' | 'drafting' | 'choosing' | 'done';
  tokens: [string, string | null];         // 플레이어별 세션 토큰 (재접속 키). waiting 동안 [1]은 null. 좌석 0 = 방장
  meta?: { name: string; isPublic: boolean; inviteKey: string | null }; // '방 만들기'로 만든 방만 존재
  waitUntil?: number;                      // waiting: 이 시각까지 상대가 오지 않으면 방을 닫는다
  offlineSince?: number | null;            // waiting: 방장 접속이 끊긴 시각 (WAIT_GRACE_MS 후 닫힘)
  deadline: number;                        // 드래프트 마감 시각 (ms)
  packs: Pack[][];                         // packs[p][round] : p에게만 보여줄 카드 5장
  picks: (Picks | null)[][];               // picks[p][round] : 서버에만 존재, 종료 전엔 본인에게만 전달
  finishedAt: [number | null, number | null]; // 제한 시간 안에 모든 라운드를 마친 시각 (못 마쳤으면 null)
  chooser: Seat | null;                    // 선·후공 선택권을 얻은 플레이어
  chooseDeadline: number | null;           // 선·후공 선택 마감 시각
  turn: Turn | null;                       // 최종 결과
  endedAt: number | null;
}

interface ChatMsg { from: Seat; text: string; at: number }

const count = (a: (Picks | null)[]) => a.filter((x) => x !== null).length;
const other = (p: number) => (1 - p) as Seat;

export class Room extends DurableObject<Env> {
  private s: State | undefined;
  private chat: ChatMsg[] = [];
  private lastChatAt: [number, number] = [0, 0]; // 도배 방지용 (메모리에만 보관)

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get<State>('s');
      if (s?.v === STATE_VERSION) {
        this.s = s;
        this.chat = (await ctx.storage.get<ChatMsg[]>('chat')) ?? [];
      }
      else if (s) await ctx.storage.deleteAll(); // 규칙이 바뀌기 전의 방은 호환되지 않으므로 폐기
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private save() { return this.ctx.storage.put('s', this.s); }

  // Matchmaker가 RPC로 호출
  async init(tokens: [string, string]) {
    this.s = {
      v: STATE_VERSION, phase: 'drafting', tokens, deadline: Date.now() + DRAFT_MS, packs: dealPacks(),
      picks: [Array(ROUNDS).fill(null), Array(ROUNDS).fill(null)],
      finishedAt: [null, null], chooser: null, chooseDeadline: null, turn: null, endedAt: null,
    };
    await this.save();
    await this.ctx.storage.setAlarm(this.s.deadline);
  }

  // Matchmaker가 RPC로 호출: '방 만들기' — 상대가 올 때까지 대기 상태로 시작
  async initCustom(a: { token: string; name: string; isPublic: boolean; inviteKey: string | null }): Promise<boolean> {
    if (this.s) return false;
    const now = Date.now();
    this.s = {
      v: STATE_VERSION, phase: 'waiting', tokens: [a.token, null], deadline: 0, packs: [[], []], picks: [[], []],
      finishedAt: [null, null], chooser: null, chooseDeadline: null, turn: null, endedAt: null,
      meta: { name: a.name, isPublic: a.isPublic, inviteKey: a.inviteKey },
      waitUntil: now + WAIT_MAX_MS, offlineSince: now, // 방장이 아직 접속 전이므로 유예 시간부터 센다
    };
    await this.save();
    await this.armWait();
    return true;
  }

  // Matchmaker가 RPC로 호출: 상대가 입장 -> 드래프트 시작
  async startDraft(guestToken: string): Promise<boolean> {
    const s = this.s;
    if (!s || s.phase !== 'waiting' || s.tokens[1] !== null) return false;
    s.tokens[1] = guestToken;
    s.phase = 'drafting';
    s.packs = dealPacks();
    s.picks = [Array(ROUNDS).fill(null), Array(ROUNDS).fill(null)];
    s.deadline = Date.now() + DRAFT_MS;
    s.waitUntil = undefined;
    s.offlineSince = undefined;
    await this.save();
    await this.ctx.storage.setAlarm(s.deadline);
    this.broadcastState(); // 대기실에 있던 방장 화면이 드래프트 화면으로 바뀐다
    return true;
  }

  async fetch(req: Request) {
    const s = this.s;
    if (!s) return new Response('no room', { status: 404 });
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });

    const token = new URL(req.url).searchParams.get('token');
    const idx = token ? s.tokens.indexOf(token) : -1;
    if (idx < 0) return new Response('forbidden', { status: 403 });
    const p = idx as Seat;

    for (const old of this.ctx.getWebSockets(String(p))) old.close(4000, 'replaced'); // 다중 탭 방지
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [String(p)]);
    if (s.phase === 'waiting' && s.offlineSince != null) { // 방장이 돌아왔다 -> 닫힘 유예 해제
      s.offlineSince = null;
      await this.save();
      await this.armWait();
    }
    server.send(JSON.stringify(this.snapshot(p)));
    this.sendTo(other(p), { type: 'presence', online: true });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const s = this.s;
    if (!s || typeof raw !== 'string') return;
    const now = Date.now(); // 선착순 판정을 위해 메시지 수신 직후의 시각을 사용
    const p = Number(this.ctx.getTags(ws)[0]) as Seat;

    let m: any;
    try { m = JSON.parse(raw); } catch { return; }

    if (m?.type === 'chat') return this.onChat(s, p, m, now);
    if (m?.type === 'leave') return this.onLeave(s, p);
    if (s.phase === 'drafting') await this.onPick(s, p, m, now);
    else if (s.phase === 'choosing') await this.onTurn(s, p, m, now);
  }

  // ---- 채팅: 드래프트가 끝난 뒤(선·후공 단계 포함) 두 플레이어끼리만 ----
  private async onChat(s: State, p: Seat, m: any, now: number) {
    if (s.phase === 'waiting' || s.phase === 'drafting' || typeof m.text !== 'string') return;
    // 제어문자 제거, 공백 정리, 길이 제한
    const text = m.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CHAT_MAX_LEN);
    if (!text) return;
    if (now - this.lastChatAt[p] < CHAT_MIN_GAP_MS) return;
    this.lastChatAt[p] = now;

    this.chat.push({ from: p, text, at: now });
    if (this.chat.length > CHAT_MAX_MSGS) this.chat.splice(0, this.chat.length - CHAT_MAX_MSGS);
    await this.ctx.storage.put('chat', this.chat); // 재접속/하이버네이션 후에도 유지

    const at = now;
    for (const seat of [0, 1] as const) this.sendTo(seat, { type: 'chat', msg: { mine: seat === p, text, at } });
  }

  // ---- 1) 드래프트: 라운드마다 5장 중 3장 ----
  private async onPick(s: State, p: Seat, m: any, now: number) {
    if (now > s.deadline || m?.type !== 'pick') return;
    if (m.round !== count(s.picks[p])) return; // 현재 라운드만 선택 가능 (순서 강제)
    const choices = parsePicks(m.choices);
    if (!choices) return;

    const round: number = m.round;
    s.picks[p][round] = choices;
    const done = count(s.picks[p]);
    if (done === ROUNDS) s.finishedAt[p] = now; // 제한 시간 안에 전부 마친 시각
    await this.save();

    // 다음 팩은 이 시점에야 처음 본인에게만 전달된다. (선택 전에는 누구에게도 공개되지 않음)
    const next = round + 1 < ROUNDS ? s.packs[p][round + 1] : null;
    this.sendTo(p, { type: 'picked', round, choices, next });
    this.sendTo(other(p), { type: 'progress', done }); // 개수만 공개, 카드 정보 없음

    if (s.picks.every((a) => count(a) === ROUNDS)) await this.endDraft();
  }

  // 드래프트 종료 (둘 다 완료 or 마감 시각) -> 선·후공 결정 단계로
  private async endDraft() {
    const s = this.s!;
    if (s.phase !== 'drafting') return;
    for (const picks of s.picks)
      for (let i = 0; i < ROUNDS; i++) if (picks[i] === null) picks[i] = randomPicks();

    const [a, b] = s.finishedAt;
    let chooser: Seat | null = null;
    let reason: TurnBy = 'late'; // 둘 다 제한 시간 초과
    if (a !== null && b !== null) {
      if (a === b) reason = 'tie';       // 같은 시각
      else chooser = a < b ? 0 : 1;      // 먼저 끝낸 쪽
    } else if (a !== null) chooser = 0;  // 한쪽만 제한 시간 안에 끝냄
    else if (b !== null) chooser = 1;

    if (chooser === null) return this.finish(randInt(2) as Seat, reason, null);

    s.phase = 'choosing';
    s.chooser = chooser;
    s.chooseDeadline = Date.now() + TURN_CHOOSE_MS;
    await this.save();
    await this.ctx.storage.setAlarm(s.chooseDeadline);
    this.broadcastState();
  }

  // ---- 2) 선·후공: 먼저 끝낸 플레이어가 제한 시간 안에 선택 ----
  private async onTurn(s: State, p: Seat, m: any, now: number) {
    if (m?.type !== 'turn' || p !== s.chooser || typeof m.first !== 'boolean') return;
    if (now > s.chooseDeadline!) return; // 시간 초과 -> alarm()이 무작위로 결정
    await this.finish(m.first ? p : other(p), 'choice', p);
  }

  private async finish(first: Seat, by: TurnBy, chooser: Seat | null) {
    const s = this.s!;
    if (s.phase === 'done') return;
    s.phase = 'done';
    s.turn = { first, by, chooser: by === 'tie' || by === 'late' ? null : (chooser ?? s.chooser) };
    s.endedAt = Date.now();
    await this.save();
    await this.ctx.storage.setAlarm(s.endedAt + ARCHIVE_TTL_MS); // 24시간 뒤 방 삭제
    this.broadcastState();
    await this.publish();
    await this.releaseLobby(); // 드래프트가 끝났으니 두 플레이어는 다른 방에 들어갈 수 있다 (결과·채팅은 토큰으로 계속 열람)
  }

  // 로비의 '참여 중' 기록 삭제. 실패해도 expires_at 이 지나면 로비가 알아서 정리한다.
  private async releaseLobby() {
    const id = this.ctx.id.toString();
    const lobby = this.env.MATCHMAKER.get(this.env.MATCHMAKER.idFromName('global'));
    for (let i = 0; i < 2; i++) {
      try { await lobby.releaseRoom(id); return; } catch (e) { console.error('lobby release failed', e); }
    }
  }

  // ---- 0) 대기실: 방장이 상대를 기다린다 ----
  private async onLeave(s: State, p: Seat) {
    if (s.phase === 'waiting' && p === 0) await this.destroyWaiting('closed'); // 방장이 직접 방 닫기
  }

  // 방을 없앤다. this.s 를 가장 먼저 동기적으로 지우므로, 이후 도착하는 startDraft/접속은 모두 거절된다.
  private async destroyWaiting(reason: 'closed' | 'expired') {
    if (!this.s) return;
    const sockets = this.ctx.getWebSockets();
    this.s = undefined;
    this.chat = [];
    for (const ws of sockets) {
      try { ws.send(JSON.stringify({ type: 'closed', reason })); ws.close(1000, 'closed'); } catch {}
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    await this.releaseLobby();
  }

  // 대기 중 알람: 최대 대기 시간 또는 (방장 접속 끊김 + 유예 시간) 중 빠른 쪽
  private async armWait() {
    const s = this.s!;
    const until = s.waitUntil ?? Date.now();
    await this.ctx.storage.setAlarm(s.offlineSince == null ? until : Math.min(until, s.offlineSince + WAIT_GRACE_MS));
  }

  private async onWaitAlarm() {
    const s = this.s!;
    const now = Date.now();
    const online = this.isOnline(0);
    if (online) s.offlineSince = null;
    else s.offlineSince ??= now;
    if (now >= (s.waitUntil ?? 0) || (!online && now >= s.offlineSince! + WAIT_GRACE_MS)) return this.destroyWaiting('expired');
    await this.save();
    await this.armWait();
  }

  // 종료된 방의 결과를 공개 목록(Archive)에 등록
  private async publish() {
    const s = this.s!;
    const decks = buildDecks(s.packs, s.picks as Picks[][]);
    const preview = [0, 1].map((p) => s.picks[p][0]!.map((i) => s.packs[p][0][i])) as [number[], number[]];
    try {
      await this.env.ARCHIVE.get(this.env.ARCHIVE.idFromName('global')).add({
        id: this.ctx.id.toString(), endedAt: s.endedAt!, decks, turn: s.turn!, preview,
      });
    } catch (e) {
      console.error('archive add failed', e); // 등록 실패해도 대전 자체에는 영향 없음
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    try { ws.close(code === 1005 ? 1000 : code, reason); } catch {}
    await this.afterDisconnect(ws);
  }
  async webSocketError(ws: WebSocket) { await this.afterDisconnect(ws); }

  private async afterDisconnect(ws: WebSocket) {
    const s = this.s;
    const p = Number(this.ctx.getTags(ws)[0]);
    if (this.isOnline(p)) return;
    this.sendTo(other(p), { type: 'presence', online: false });
    if (s?.phase === 'waiting' && p === 0) { // 방장이 나갔다 -> 유예 시간 뒤에도 안 돌아오면 방을 닫는다
      s.offlineSince ??= Date.now();
      await this.save();
      await this.armWait();
    }
  }

  // 드래프트 마감 -> 선·후공 단계 / 선택 마감 -> 무작위 결정 / 종료 24시간 후 -> 방 삭제
  async alarm() {
    const s = this.s;
    if (!s) return;
    if (s.phase === 'waiting') return this.onWaitAlarm();
    if (s.phase === 'drafting') return this.endDraft();
    if (s.phase === 'choosing') return this.finish(randInt(2) as Seat, 'timeout', s.chooser);
    for (const ws of this.ctx.getWebSockets()) try { ws.close(1000, 'room expired'); } catch {}
    await this.ctx.storage.deleteAll(); // 채팅 기록도 함께 삭제됨
    this.s = undefined;
    this.chat = [];
  }

  // 플레이어 p에게 보내도 되는 정보만 담는다. (상대 packs/picks는 절대 포함하지 않음)
  private snapshot(p: Seat) {
    const s = this.s!;
    if (s.phase === 'waiting') {
      return {
        type: 'state', phase: 'waiting', now: Date.now(), deadline: 0,
        rounds: ROUNDS, mainRounds: MAIN_ROUNDS, packSize: PACK_SIZE, pickCount: PICKS_PER_ROUND,
        packs: [], picks: [], opponentOnline: false, opponentDone: 0,
        // 초대 키는 방장에게만 전달한다
        room: { name: s.meta?.name ?? '', isPublic: s.meta?.isPublic ?? true, inviteKey: p === 0 ? (s.meta?.inviteKey ?? null) : null },
      };
    }
    const mine = count(s.picks[p]);
    const revealed = s.phase === 'drafting' ? Math.min(mine + 1, ROUNDS) : ROUNDS; // 이미 고른 라운드 + 현재 라운드
    const snap: Record<string, unknown> = {
      type: 'state', phase: s.phase, now: Date.now(), deadline: s.deadline,
      rounds: ROUNDS, mainRounds: MAIN_ROUNDS, packSize: PACK_SIZE, pickCount: PICKS_PER_ROUND,
      packs: s.packs[p].slice(0, revealed), picks: s.picks[p],
      opponentOnline: this.isOnline(other(p)), opponentDone: count(s.picks[other(p)]),
    };
    if (s.meta) snap.roomName = s.meta.name;
    if (s.phase !== 'drafting') {
      // 드래프트가 끝난 뒤에는 두 덱이 공개된다. (선·후공 선택도 이 정보를 보고 한다)
      const d = buildDecks(s.packs, s.picks as Picks[][]);
      snap.result = { me: d[p], opponent: d[other(p)] };
    }
    if (s.phase !== 'drafting') snap.chat = this.chat.map((c) => ({ mine: c.from === p, text: c.text, at: c.at }));
    if (s.phase === 'choosing') snap.choose = { byMe: s.chooser === p, deadline: s.chooseDeadline };
    if (s.phase === 'done') {
      const t = s.turn!;
      snap.turn = {
        firstIsMe: t.first === p, by: t.by,
        chooserIsMe: t.chooser === null ? null : t.chooser === p,
      };
    }
    return snap;
  }

  private broadcastState() { for (const p of [0, 1] as const) this.sendTo(p, this.snapshot(p)); }

  private isOnline(p: number) {
    return this.ctx.getWebSockets(String(p)).some((w) => w.readyState === WebSocket.OPEN);
  }

  private sendTo(p: number, msg: unknown) {
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets(String(p))) try { ws.send(data); } catch {}
  }
}
