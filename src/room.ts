import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import {
  DEFAULT_SETTINGS, TURN_CHOOSE_MS, ARCHIVE_TTL_MS, draftMs,
  dealPacks, defaultPlan, makePlan, parsePicks, parseSettings, randInt, randomPicks, buildDecks, sameSettings,
  type Kind, type Pack, type Picks, type Seat, type Settings, type Turn, type TurnBy,
} from './draft';
import { loadForbidden } from './regulation';
import { WAIT_GRACE_MS, WAIT_MAX_MS, newInviteKey } from './lobby';

const STATE_VERSION = 3; // 새 필드는 모두 선택값이라 v3 상태와 호환된다. (진행 중이던 방을 폐기하지 않는다)

// ---- 채팅 (방 안에서는 언제든지. 두 플레이어가 모두 방을 나가면 방과 함께 사라진다) ----
const CHAT_MAX_LEN = 200;     // 메시지 최대 길이
const CHAT_MAX_MSGS = 200;    // 방에 보관하는 최대 메시지 수 (오래된 것부터 삭제)
const CHAT_MIN_GAP_MS = 500;  // 같은 플레이어의 연속 전송 최소 간격

interface State {
  v: number;
  // waiting : 방장 혼자 상대를 기다리는 중 ('방 만들기' 전용) — 이때만 방장이 설정을 바꿀 수 있다
  // lobby   : 상대가 입장했고, 상대의 '준비 완료' 뒤에 방장이 '시작'을 누르기를 기다리는 중 — 설정 고정
  //           (이 단계에서 방장이 나가거나 오래 돌아오지 않으면 접속 중인 상대가 방장이 되어 waiting 으로 돌아간다)
  // drafting: 카드 선택 중 / choosing: 먼저 끝낸 플레이어가 선·후공 선택 중 / done: 종료
  phase: 'waiting' | 'lobby' | 'drafting' | 'choosing' | 'done';
  tokens: [string, string | null];         // 플레이어별 세션 토큰 (재접속 키). waiting 동안 [1]은 null. 좌석 0 = 방장
  meta?: { name: string; isPublic: boolean; inviteKey: string | null }; // '방 만들기'로 만든 방만 존재
  settings?: Settings;                     // 없으면(기존 방·무작위 매칭) DEFAULT_SETTINGS
  rev?: number;                            // 설정을 바꿀 때마다 +1
  plan?: Kind[];                           // 라운드별 메인/엑스트라. 드래프트 시작 시 정해진다
  waitUntil?: number;                      // waiting/lobby: 이 시각까지 시작하지 않으면 방을 닫는다
  offlineSince?: number | null;            // waiting/lobby: 방장 접속이 끊긴 시각 (WAIT_GRACE_MS 후 방 닫힘)
  guestOfflineSince?: number | null;       // lobby: 상대 접속이 끊긴 시각 (WAIT_GRACE_MS 후 자리 비움)
  guestReady?: boolean;                    // lobby: 상대(게스트)가 '준비 완료'를 눌렀는가. 방장은 이때만 시작할 수 있다.
  left?: [boolean, boolean];               // done: 방을 나간 플레이어
  deadline: number;                        // 드래프트 마감 시각 (ms)
  packs: Pack[][];                         // packs[p][round] : p에게만 보여줄 카드들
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
const cfg = (s: State): Settings => s.settings ?? DEFAULT_SETTINGS;
const planOf = (s: State): Kind[] => s.plan ?? defaultPlan();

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
  private lobbyStub() { return this.env.MATCHMAKER.get(this.env.MATCHMAKER.idFromName('global')); }

  // Matchmaker가 RPC로 호출: 무작위 매칭 — 기존 규칙으로 곧바로 시작
  async init(tokens: [string, string]) {
    const settings = DEFAULT_SETTINGS, plan = makePlan(settings);
    const forbidden = await loadForbidden(settings.format);
    this.s = {
      v: STATE_VERSION, phase: 'drafting', tokens, settings, plan, deadline: Date.now() + draftMs(settings),
      packs: dealPacks(settings, plan, forbidden),
      picks: [Array(plan.length).fill(null), Array(plan.length).fill(null)],
      finishedAt: [null, null], chooser: null, chooseDeadline: null, turn: null, endedAt: null,
    };
    await this.save();
    await this.ctx.storage.setAlarm(this.s.deadline);
  }

  // Matchmaker가 RPC로 호출: '방 만들기' — 상대가 올 때까지 대기 상태로 시작
  async initCustom(a: { token: string; name: string; isPublic: boolean; inviteKey: string | null; settings: Settings }): Promise<boolean> {
    if (this.s) return false;
    const settings = parseSettings(a.settings);
    if (!settings) return false;
    const now = Date.now();
    this.s = {
      v: STATE_VERSION, phase: 'waiting', tokens: [a.token, null], settings, rev: 0, deadline: 0, packs: [[], []], picks: [[], []],
      finishedAt: [null, null], chooser: null, chooseDeadline: null, turn: null, endedAt: null,
      meta: { name: a.name, isPublic: a.isPublic, inviteKey: a.inviteKey },
      waitUntil: now + WAIT_MAX_MS, offlineSince: now, // 방장이 아직 접속 전이므로 유예 시간부터 센다
    };
    await this.save();
    await this.armWait();
    return true;
  }

  // Matchmaker가 RPC로 호출: 상대가 입장 -> 드래프트는 시작하지 않고 로비 상태로. 이 순간부터 설정은 고정된다.
  async guestJoin(guestToken: string): Promise<boolean> {
    const s = this.s;
    if (!s || s.phase !== 'waiting' || s.tokens[1] !== null) return false;
    const now = Date.now();
    s.tokens[1] = guestToken;
    s.phase = 'lobby';
    s.guestOfflineSince = now; // 아직 접속 전이므로 유예 시간부터 센다
    s.guestReady = false;
    s.waitUntil = now + WAIT_MAX_MS;
    this.chat = [];
    await this.save();
    await this.armWait();
    this.broadcastState(); // 대기실에 있던 방장 화면이 로비 화면으로 바뀐다
    return true;
  }

  // 접속을 받자마자 닫는다. 클라이언트가 "이 방에는 더는 들어갈 수 없다"(4403/4404)를 알아채고 재접속을 멈추게 하려는 것.
  // (HTTP 403/404 로 거절하면 브라우저는 이유를 알 수 없어 계속 재시도한다)
  private rejectSocket(code: 4403 | 4404, reason: string) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.close(code, reason);
    return new Response(null, { status: 101, webSocket: client });
  }

  async fetch(req: Request) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const s = this.s;
    if (!s) return this.rejectSocket(4404, 'no room');

    const token = new URL(req.url).searchParams.get('token');
    const idx = token ? s.tokens.indexOf(token) : -1;
    if (idx < 0 || s.left?.[idx]) return this.rejectSocket(4403, 'forbidden'); // 방장 권한을 넘기고 나간 사람의 옛 토큰도 여기서 걸러진다
    const p = idx as Seat;

    for (const old of this.ctx.getWebSockets(String(p))) old.close(4000, 'replaced'); // 다중 탭 방지
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [String(p)]);
    if (s.phase === 'waiting' || s.phase === 'lobby') { // 돌아왔다 -> 닫힘/자리 비움 유예 해제
      const back = p === 0 ? s.offlineSince != null : s.guestOfflineSince != null;
      if (back) {
        if (p === 0) s.offlineSince = null; else s.guestOfflineSince = null;
        await this.save();
        await this.armWait();
      }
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
    if (m?.type === 'settings') return this.onSettings(s, p, m);
    if (m?.type === 'ready') return this.onReady(s, p, m);
    if (m?.type === 'start') return this.onStart(s, p);
    if (s.phase === 'drafting') await this.onPick(s, p, m, now);
    else if (s.phase === 'choosing') await this.onTurn(s, p, m, now);
  }

  // ---- 채팅: 두 플레이어가 모두 있는 동안이라면 단계와 상관없이 (로비·드래프트·종료 후) ----
  private async onChat(s: State, p: Seat, m: any, now: number) {
    if (s.phase === 'waiting' || typeof m.text !== 'string') return; // 상대가 아직 없다
    if (s.left?.[other(p)]) return;                                   // 상대가 방을 나갔다
    // 제어문자 제거, 공백 정리, 길이 제한
    const text = m.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, CHAT_MAX_LEN);
    if (!text) return;
    if (now - this.lastChatAt[p] < CHAT_MIN_GAP_MS) return;
    this.lastChatAt[p] = now;

    this.chat.push({ from: p, text, at: now });
    if (this.chat.length > CHAT_MAX_MSGS) this.chat.splice(0, this.chat.length - CHAT_MAX_MSGS);
    await this.ctx.storage.put('chat', this.chat); // 재접속/하이버네이션 후에도 유지

    for (const seat of [0, 1] as const) this.sendTo(seat, { type: 'chat', msg: { mine: seat === p, text, at: now } });
  }

  // ---- 0-a) 설정 변경: 방장만, 상대가 입장하기 전(waiting)에만 ----
  private async onSettings(s: State, p: Seat, m: any) {
    if (s.phase !== 'waiting' || p !== 0) return; // 상대가 들어온 뒤에는 조건을 바꿀 수 없다
    const next = parseSettings(m.settings);
    if (!next) return void this.sendTo(p, { type: 'error', code: 'bad_settings' });
    if (sameSettings(next, cfg(s))) return void this.sendTo(p, this.snapshot(p));

    s.settings = next;
    s.rev = (s.rev ?? 0) + 1;
    await this.save();
    this.broadcastState();
    // 로비(목록·초대 화면)에 보이는 값도 맞춘다. 실패해도 방 자체의 설정이 기준이다.
    try { await this.lobbyStub().updateSettings(this.ctx.id.toString(), next, s.rev); }
    catch (e) { console.error('lobby updateSettings failed', e); }
  }

  // ---- 0-b) 준비 완료: 게스트만, 로비에서만. 방장은 게스트가 준비 완료 상태일 때만 시작할 수 있다 ----
  private async onReady(s: State, p: Seat, m: any) {
    if (s.phase !== 'lobby' || p !== 1 || typeof m.ready !== 'boolean') return;
    if (!!s.guestReady === m.ready) return void this.sendTo(p, { type: 'ready', ready: m.ready });
    s.guestReady = m.ready;
    await this.save();
    for (const seat of [0, 1] as const) this.sendTo(seat, { type: 'ready', ready: m.ready });
  }

  // ---- 0-c) 시작: 방장만, 상대가 입장해 있고 '준비 완료' 상태일 때만 ----
  private async onStart(s: State, p: Seat) {
    if (s.phase !== 'lobby' || p !== 0) return;
    // 금제 목록을 받아 오는 동안(await) 다른 메시지가 끼어들 수 있으므로, 받은 뒤에 조건을 다시 확인한다. (중복 시작 방지)
    const forbidden = await loadForbidden(cfg(s).format);
    if (s.phase !== 'lobby') return;
    if (!this.isOnline(1)) return void this.sendTo(p, { type: 'error', code: 'guest_offline' });
    if (!s.guestReady) return void this.sendTo(p, { type: 'error', code: 'not_ready' });

    // 시작 직전에 설정을 다시 검증한다. (카드팩 목록이 다시 빌드되어 고른 팩이 사라졌거나 카드가 모자라게 된 경우를 막는다)
    if (!parseSettings(cfg(s))) return void this.sendTo(p, { type: 'error', code: 'bad_settings' });

    const settings = cfg(s), plan = makePlan(settings);
    s.phase = 'drafting';
    s.plan = plan;
    s.packs = dealPacks(settings, plan, forbidden);
    s.picks = [Array(plan.length).fill(null), Array(plan.length).fill(null)];
    s.finishedAt = [null, null];
    s.deadline = Date.now() + draftMs(settings);
    s.waitUntil = undefined; s.offlineSince = undefined; s.guestOfflineSince = undefined; s.guestReady = undefined;
    await this.save();
    await this.ctx.storage.setAlarm(s.deadline);
    this.broadcastState(); // 두 화면 모두 드래프트 화면으로 바뀐다 (채팅 기록은 그대로)
    try { await this.lobbyStub().markDrafting(this.ctx.id.toString(), settings); }
    catch (e) { console.error('lobby markDrafting failed', e); }
  }

  // ---- 1) 드래프트: 라운드마다 packSize장 중 pickCount장 ----
  private async onPick(s: State, p: Seat, m: any, now: number) {
    if (now > s.deadline || m?.type !== 'pick') return;
    const plan = planOf(s), rounds = plan.length;
    if (m.round !== count(s.picks[p])) return; // 현재 라운드만 선택 가능 (순서 강제)
    const choices = parsePicks(m.choices, cfg(s));
    if (!choices) return;

    const round: number = m.round;
    s.picks[p][round] = choices;
    const done = count(s.picks[p]);
    if (done === rounds) s.finishedAt[p] = now; // 제한 시간 안에 전부 마친 시각
    await this.save();

    // 다음 팩은 이 시점에야 처음 본인에게만 전달된다. (선택 전에는 누구에게도 공개되지 않음)
    const hasNext = round + 1 < rounds;
    this.sendTo(p, { type: 'picked', round, choices, next: hasNext ? s.packs[p][round + 1] : null, nextKind: hasNext ? plan[round + 1] : null });
    this.sendTo(other(p), { type: 'progress', done }); // 개수만 공개, 카드 정보 없음

    if (s.picks.every((a) => count(a) === rounds)) await this.endDraft();
  }

  // 드래프트 종료 (둘 다 완료 or 마감 시각) -> 선·후공 결정 단계로
  private async endDraft() {
    const s = this.s!;
    if (s.phase !== 'drafting') return;
    const rounds = planOf(s).length;
    for (const picks of s.picks)
      for (let i = 0; i < rounds; i++) if (picks[i] === null) picks[i] = randomPicks(cfg(s));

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
    for (let i = 0; i < 2; i++) {
      try { await this.lobbyStub().releaseRoom(id); return; } catch (e) { console.error('lobby release failed', e); }
    }
  }

  // ---- 방 나가기 ----
  //  waiting: 방장이 방을 닫는다
  //  lobby  : 방장이 나가면 접속 중인 상대가 방장이 된다(상대가 접속 중이 아니면 방이 닫힌다). 상대가 나가면 다시 상대를 기다린다.
  //  done   : 나간 사람은 더는 이 방에 들어올 수 없다. 두 사람이 모두 나가면 방과 채팅이 삭제된다.
  //  drafting/choosing 중에는 나갈 수 없다.
  private async onLeave(s: State, p: Seat) {
    if (s.phase === 'waiting' && p === 0) return this.destroyRoom('closed');
    if (s.phase === 'lobby') {
      if (p === 1) return this.removeGuest('left');
      return this.isOnline(1) ? this.transferHost('left') : this.destroyRoom('closed');
    }
    if (s.phase === 'done') return this.markLeft(s, p);
  }

  private async markLeft(s: State, p: Seat) {
    s.left ??= [false, false];
    if (s.left[p]) return;
    s.left[p] = true;
    this.sendTo(other(p), { type: 'left' }); // 상대 화면: 더 이상 대화할 수 없다고 안내
    for (const ws of this.ctx.getWebSockets(String(p))) {
      try { ws.send(JSON.stringify({ type: 'closed', reason: 'left' })); ws.close(1000, 'left'); } catch {}
    }
    if (s.left[0] && s.left[1]) { // 모두 나갔다 -> 채팅을 포함해 방을 지운다. (종료된 방 목록의 덱 기록은 별도로 24시간 유지)
      this.s = undefined;
      this.chat = [];
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return;
    }
    await this.save();
  }

  // 대기/로비 방을 없앤다. this.s 를 가장 먼저 동기적으로 지우므로, 이후 도착하는 guestJoin/접속은 모두 거절된다.
  private async destroyRoom(reason: 'closed' | 'expired') {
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

  // 로비에서 상대를 내보내고 다시 '상대 대기' 상태로 되돌린다. (상대가 스스로 나감 / 오래 접속하지 않음)
  private async removeGuest(reason: 'left' | 'idle') {
    const s = this.s;
    if (!s || s.phase !== 'lobby') return;
    const guestSockets = this.ctx.getWebSockets('1');
    s.tokens[1] = null;
    s.phase = 'waiting';
    s.guestOfflineSince = undefined;
    s.guestReady = undefined;
    s.waitUntil = Date.now() + WAIT_MAX_MS;
    this.chat = []; // 다음에 들어오는 사람이 이전 대화를 보지 않도록
    for (const ws of guestSockets) {
      try { ws.send(JSON.stringify({ type: 'closed', reason })); ws.close(1000, 'left'); } catch {}
    }
    await this.save();
    await this.ctx.storage.delete('chat');
    await this.armWait();
    this.broadcastState(); // 방장 화면: 다시 대기실(설정 변경 가능)
    try { await this.lobbyStub().releaseGuest(this.ctx.id.toString()); }
    catch (e) { console.error('lobby releaseGuest failed', e); }
  }

  // 로비에서 방장이 나갔다(스스로 나감 / 오래 접속하지 않음) -> 접속 중인 상대(좌석 1)가 방장(좌석 0)을 넘겨받고, 방은 다시 '상대 대기' 상태가 된다.
  // 좌석 번호는 WebSocket 태그에 묶여 있어 바꿀 수 없으므로, 새 방장의 연결은 4001 로 닫아 같은 토큰으로 다시 접속하게 한다.
  // 비공개 방은 초대 키를 새로 만든다. (나간 사람이 옛 링크로 곧바로 다시 들어오지 못하게)
  private async transferHost(reason: 'left' | 'idle') {
    const s = this.s;
    if (!s || s.phase !== 'lobby' || s.tokens[1] === null) return;
    const oldHost = this.ctx.getWebSockets('0'), newHost = this.ctx.getWebSockets('1');
    const now = Date.now();

    // await 전에 동기적으로 상태를 바꾼다. (그 사이 도착하는 메시지·접속이 옛 상태를 보지 않도록)
    s.tokens = [s.tokens[1], null];
    s.phase = 'waiting';
    s.guestReady = undefined;
    s.guestOfflineSince = undefined;
    s.offlineSince = now;                 // 새 방장은 새 좌석으로 다시 접속하기 전이므로 유예 시간부터 센다
    s.waitUntil = now + WAIT_MAX_MS;
    if (s.meta && !s.meta.isPublic) s.meta.inviteKey = newInviteKey();
    this.chat = [];
    const inviteKey = s.meta?.isPublic === false ? s.meta.inviteKey : null;

    for (const ws of oldHost) {
      try { ws.send(JSON.stringify({ type: 'closed', reason: reason === 'left' ? 'left' : 'handover' })); ws.close(1000, 'handover'); } catch {}
    }
    for (const ws of newHost) {
      try { ws.send(JSON.stringify({ type: 'promoted', reason })); ws.close(4001, 'promoted'); } catch {}
    }

    await this.save();
    await this.ctx.storage.delete('chat');
    await this.armWait();
    for (let i = 0; i < 2; i++) { // 로비 기록(방장 ID, 상태, 초대 키)도 맞춘다. 실패해도 방 자체의 상태가 기준이다.
      try { await this.lobbyStub().transferHost(this.ctx.id.toString(), inviteKey); return; }
      catch (e) { console.error('lobby transferHost failed', e); }
    }
  }

  // 대기/로비 중 알람: 가장 이른 시각 = 최대 대기 시간 / 방장 접속 끊김 + 유예 / (로비) 상대 접속 끊김 + 유예
  private async armWait() {
    const s = this.s!;
    let at = s.waitUntil ?? Date.now();
    if (s.offlineSince != null) at = Math.min(at, s.offlineSince + WAIT_GRACE_MS);
    if (s.phase === 'lobby' && s.guestOfflineSince != null) at = Math.min(at, s.guestOfflineSince + WAIT_GRACE_MS);
    await this.ctx.storage.setAlarm(at);
  }

  private async onWaitAlarm() {
    const s = this.s!;
    const now = Date.now();
    const hostOn = this.isOnline(0);
    if (hostOn) s.offlineSince = null; else s.offlineSince ??= now;
    if (s.phase === 'lobby') {
      if (this.isOnline(1)) s.guestOfflineSince = null; else s.guestOfflineSince ??= now;
    }
    if (now >= (s.waitUntil ?? 0)) return this.destroyRoom('expired');
    if (!hostOn && now >= s.offlineSince! + WAIT_GRACE_MS) {
      // 로비에서 방장이 돌아오지 않으면 접속 중인 상대가 방장을 넘겨받는다. 넘겨줄 사람이 없으면 방을 닫는다.
      if (s.phase === 'lobby' && this.isOnline(1)) return this.transferHost('idle');
      return this.destroyRoom('expired');
    }
    if (s.phase === 'lobby' && s.guestOfflineSince != null && now >= s.guestOfflineSince + WAIT_GRACE_MS) return this.removeGuest('idle');
    await this.save();
    await this.armWait();
  }

  // 종료된 방의 결과를 공개 목록(Archive)에 등록
  private async publish() {
    const s = this.s!;
    const decks = buildDecks(s.packs, s.picks as Picks[][], planOf(s));
    // 목록 썸네일: 첫 라운드에서 각자 고른 카드 (최대 5장)
    const preview = [0, 1].map((p) => s.picks[p][0]!.map((i) => s.packs[p][0][i]).slice(0, 5)) as [number[], number[]];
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
    } else if (s?.phase === 'lobby') {       // 로비: 방장이면 방장 권한 이양 유예, 상대면 자리 비움 유예
      if (p === 0) s.offlineSince ??= Date.now();
      else {
        s.guestOfflineSince ??= Date.now();
        if (s.guestReady) { s.guestReady = false; this.sendTo(0, { type: 'ready', ready: false }); } // 접속이 끊기면 준비 상태도 풀린다
      }
      await this.save();
      await this.armWait();
    }
  }

  // 대기/로비 만료 / 드래프트 마감 -> 선·후공 단계 / 선택 마감 -> 무작위 결정 / 종료 24시간 후 -> 방 삭제
  async alarm() {
    const s = this.s;
    if (!s) return;
    if (s.phase === 'waiting' || s.phase === 'lobby') return this.onWaitAlarm();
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
    const settings = cfg(s), plan = planOf(s);
    const chat = this.chat.map((c) => ({ mine: c.from === p, text: c.text, at: c.at }));
    const common = {
      type: 'state', phase: s.phase, now: Date.now(), seat: p, settings,
      packSize: settings.packSize, pickCount: settings.pickCount,
      opponentLeft: !!s.left?.[other(p)],
    };

    if (s.phase === 'waiting' || s.phase === 'lobby') {
      const lobby = s.phase === 'lobby';
      return {
        ...common, deadline: 0, rounds: settings.mainRounds + settings.extraRounds, kinds: [],
        packs: [], picks: [], opponentOnline: lobby && this.isOnline(other(p)), opponentDone: 0,
        chat: lobby ? chat : [],
        guestReady: lobby && !!s.guestReady,
        // 초대 키는 방장에게만 전달한다
        room: { name: s.meta?.name ?? '', isPublic: s.meta?.isPublic ?? true, inviteKey: p === 0 ? (s.meta?.inviteKey ?? null) : null },
      };
    }

    const rounds = plan.length;
    const mine = count(s.picks[p]);
    const revealed = s.phase === 'drafting' ? Math.min(mine + 1, rounds) : rounds; // 이미 고른 라운드 + 현재 라운드
    const snap: Record<string, unknown> = {
      ...common, deadline: s.deadline, rounds, kinds: plan.slice(0, revealed),
      packs: s.packs[p].slice(0, revealed), picks: s.picks[p],
      opponentOnline: this.isOnline(other(p)), opponentDone: count(s.picks[other(p)]), chat,
    };
    if (s.meta) snap.roomName = s.meta.name;
    if (s.phase !== 'drafting') {
      // 드래프트가 끝난 뒤에는 두 덱이 공개된다. (선·후공 선택도 이 정보를 보고 한다)
      const d = buildDecks(s.packs, s.picks as Picks[][], plan);
      snap.result = { me: d[p], opponent: d[other(p)] };
    }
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
