import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { DEFAULT_SETTINGS, TURN_CHOOSE_MS, draftMs, parseSettings, type Settings } from './draft';
import {
  LIST_LIMIT, LOBBY_SLACK_MS, MAX_WAITING_ROOMS, ROOM_ID_RE, WAIT_MAX_MS,
  cleanRoomName, newInviteKey, parsePlayerId, safeEqual,
  type CreateResult, type Fail, type JoinResult, type LobbyError, type RoomInfo,
} from './lobby';

// 전역 싱글턴. 두 가지 일을 한다.
//  1) 무작위 매칭 대기열: 대기 중인 소켓을 보관하다가 두 번째가 오면 방을 만든다.
//  2) 로비: '방 만들기' 방 목록 + "한 플레이어는 한 방에만" 규칙을 한곳에서 판정한다.
//     (판정과 예약을 이 DO 하나에서 동기적으로 처리하므로 동시 입장에도 경합이 생기지 않는다.)
//
// 방 상태: waiting(방장만 있음, 설정 변경 가능) -> lobby(상대 입장, 상대의 준비 완료 + 방장의 시작 대기, 설정 고정) -> drafting.
// lobby 에서 방장이 나가면 상대가 방장이 되어 waiting 으로 돌아간다. (transferHost)
// rooms 테이블에는 '아직 끝나지 않은 방'만 존재한다. 드래프트가 끝나거나 방이 닫히면 Room이 releaseRoom()을 호출해 지운다.
// 호출이 유실돼도 expires_at 이 지나면 자동으로 없는 것으로 취급/삭제된다.

type Row = {
  id: string;
  mode: string;            // 'random' | 'custom'
  name: string;
  is_public: number;
  invite_key: string | null;
  host: string;            // playerId
  guest: string | null;    // playerId
  status: string;          // 'waiting' | 'lobby' | 'drafting'
  created_at: number;
  expires_at: number;
  settings: string | null; // JSON(Settings). null 이면 기존 규칙
  settings_rev: number;    // Room 이 설정을 바꿀 때마다 +1 (순서가 뒤바뀐 갱신 무시용)
};

const fail = (code: LobbyError, extra: Partial<Fail> = {}): Fail => ({ ok: false, code, ...extra });
const draftExpiry = (from: number, s: Settings) => from + draftMs(s) + TURN_CHOOSE_MS + LOBBY_SLACK_MS;

export class Matchmaker extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    sql.exec(
      `CREATE TABLE IF NOT EXISTS rooms (
         id TEXT PRIMARY KEY,
         mode TEXT NOT NULL,
         name TEXT NOT NULL,
         is_public INTEGER NOT NULL,
         invite_key TEXT,
         host TEXT NOT NULL,
         guest TEXT,
         status TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         expires_at INTEGER NOT NULL
       )`,
    );
    // 이미 배포된 테이블에는 새 열이 없으므로 한 번만 추가한다. (이미 있으면 오류가 나므로 무시)
    for (const col of ['settings TEXT', 'settings_rev INTEGER NOT NULL DEFAULT 0']) {
      try { sql.exec(`ALTER TABLE rooms ADD COLUMN ${col}`); } catch { /* already exists */ }
    }
    sql.exec('CREATE INDEX IF NOT EXISTS rooms_host ON rooms(host)');
    sql.exec('CREATE INDEX IF NOT EXISTS rooms_guest ON rooms(guest)');
  }

  private q<T extends Record<string, SqlStorageValue>>(query: string, ...args: SqlStorageValue[]): T[] {
    return this.ctx.storage.sql.exec<T>(query, ...args).toArray();
  }
  private run(query: string, ...args: SqlStorageValue[]) {
    this.ctx.storage.sql.exec(query, ...args);
  }

  // ---------------------------------------------------------------- 1인 1방

  // 이 플레이어가 이미 어딘가에 참여 중이면 그 정보를, 아니면 null
  private bound(playerId: string, exceptSocket?: WebSocket): Fail | null {
    const r = this.q<Pick<Row, 'id' | 'mode' | 'name'>>(
      'SELECT id, mode, name FROM rooms WHERE (host = ? OR guest = ?) AND expires_at > ? LIMIT 1',
      playerId, playerId, Date.now(),
    )[0];
    if (r) return fail('already_in_room', { kind: 'room', roomId: r.id, roomName: r.mode === 'custom' ? r.name : undefined });

    const queued = this.ctx.getWebSockets().some((s) => {
      if (s === exceptSocket || s.readyState !== WebSocket.OPEN) return false;
      const a = s.deserializeAttachment();
      return a?.waiting && a.playerId === playerId;
    });
    return queued ? fail('already_in_room', { kind: 'queue' }) : null;
  }

  // ---------------------------------------------------------------- 무작위 매칭 (WebSocket)

  async fetch(req: Request) {
    if (req.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // 클라이언트 -> {"type":"join","playerId":"<uuid>"}
  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== 'string') return;
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (m?.type !== 'join') return;

    const send = (msg: unknown) => { try { ws.send(JSON.stringify(msg)); } catch {} };
    const playerId = parsePlayerId(m.playerId);
    if (!playerId) return send({ type: 'error', ...fail('bad_request') });
    if (ws.deserializeAttachment()?.waiting) return;

    const conflict = this.bound(playerId, ws);
    if (conflict) return send({ type: 'error', ...conflict });

    const other = this.ctx.getWebSockets().find((s) => {
      if (s === ws || s.readyState !== WebSocket.OPEN) return false;
      const a = s.deserializeAttachment();
      return a?.waiting && a.playerId;
    });
    if (!other) {
      ws.serializeAttachment({ waiting: true, playerId });
      return send({ type: 'queued' });
    }

    // ---- 매칭 성사. 아래 await 전에 동기적으로 두 사람을 '방에 속함'으로 표시한다. (중복 매칭 방지)
    const otherId: string = other.deserializeAttachment().playerId;
    other.serializeAttachment({ waiting: false });
    ws.serializeAttachment({ waiting: false });

    const id = this.env.ROOM.newUniqueId();
    const roomId = id.toString();
    const tokens: [string, string] = [crypto.randomUUID(), crypto.randomUUID()];
    const now = Date.now();
    this.run(
      'INSERT INTO rooms (id, mode, name, is_public, invite_key, host, guest, status, created_at, expires_at) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?)',
      roomId, 'random', '', playerId, otherId, 'drafting', now, draftExpiry(now, DEFAULT_SETTINGS),
    );

    try {
      await this.env.ROOM.get(id).init(tokens);
    } catch (e) {
      console.error('room init failed', e);
      this.run('DELETE FROM rooms WHERE id = ?', roomId);
      for (const s of [ws, other]) {
        try { s.send(JSON.stringify({ type: 'error', ...fail('server') })); s.close(1011, 'error'); } catch {}
      }
      return;
    }
    await this.armAlarm();

    [ws, other].forEach((s, i) => {
      try {
        s.send(JSON.stringify({ type: 'matched', roomId, token: tokens[i] }));
        s.close(1000, 'matched');
      } catch {}
    });
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 ? 1000 : code); } catch {}
  }

  // ---------------------------------------------------------------- 방 만들기 (RPC)

  async createRoom(rawPlayerId: string, rawName: string, isPublic: boolean, rawSettings: unknown): Promise<CreateResult> {
    const playerId = parsePlayerId(rawPlayerId);
    if (!playerId) return fail('bad_request');
    const name = cleanRoomName(rawName);
    if (!name) return fail('bad_name');
    const settings = parseSettings(rawSettings ?? DEFAULT_SETTINGS);
    if (!settings) return fail('bad_settings');

    const conflict = this.bound(playerId);
    if (conflict) return conflict;

    this.prune();
    const open = this.q<{ c: number }>("SELECT COUNT(*) AS c FROM rooms WHERE mode = 'custom' AND status = 'waiting'")[0].c;
    if (open >= MAX_WAITING_ROOMS) return fail('too_many_rooms');

    const id = this.env.ROOM.newUniqueId();
    const roomId = id.toString();
    const token = crypto.randomUUID();
    const inviteKey = isPublic ? null : newInviteKey();
    const now = Date.now();
    this.run(
      'INSERT INTO rooms (id, mode, name, is_public, invite_key, host, guest, status, created_at, expires_at, settings, settings_rev) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0)',
      roomId, 'custom', name, isPublic ? 1 : 0, inviteKey, playerId, 'waiting', now, now + WAIT_MAX_MS + LOBBY_SLACK_MS, JSON.stringify(settings),
    );

    let ok = false;
    try { ok = await this.env.ROOM.get(id).initCustom({ token, name, isPublic, inviteKey, settings }); }
    catch (e) { console.error('room initCustom failed', e); }
    if (!ok) {
      this.run('DELETE FROM rooms WHERE id = ?', roomId);
      return fail('server');
    }
    await this.armAlarm();
    return { ok: true, roomId, token, inviteKey };
  }

  async joinRoom(rawPlayerId: string, roomId: string, key: string | null): Promise<JoinResult> {
    const playerId = parsePlayerId(rawPlayerId);
    if (!playerId || !ROOM_ID_RE.test(roomId)) return fail('bad_request');

    const row = this.q<Row>("SELECT * FROM rooms WHERE id = ? AND mode = 'custom' AND expires_at > ?", roomId, Date.now())[0];
    if (!row) return fail('not_found');

    const conflict = this.bound(playerId); // 방장이 자기 방 링크를 열면 여기서 '이미 이 방에 있음'으로 돌아간다
    if (conflict) return conflict;
    if (row.status !== 'waiting') return fail('in_progress');
    if (!row.is_public && !safeEqual(key ?? '', row.invite_key ?? '')) return fail('forbidden');

    // ---- 자리 예약: await 전에 동기적으로 처리해야 동시에 들어온 두 번째 사람이 막힌다.
    // 입장해도 드래프트는 시작되지 않는다. 방장이 '시작'을 누를 때까지 lobby 상태로 대기한다.
    const token = crypto.randomUUID();
    const now = Date.now();
    this.run('UPDATE rooms SET guest = ?, status = ?, expires_at = ? WHERE id = ?', playerId, 'lobby', now + WAIT_MAX_MS + LOBBY_SLACK_MS, roomId);

    let joined: boolean | null = null; // null: 호출 자체가 실패
    try { joined = await this.env.ROOM.get(this.env.ROOM.idFromString(roomId)).guestJoin(token); }
    catch (e) { console.error('room guestJoin failed', e); }

    if (joined !== true) {
      if (joined === false) this.run('DELETE FROM rooms WHERE id = ?', roomId); // 방이 이미 사라짐
      else this.run('UPDATE rooms SET guest = NULL, status = ?, expires_at = ? WHERE id = ?', 'waiting', row.expires_at, roomId);
      return fail(joined === false ? 'not_found' : 'server');
    }
    await this.armAlarm();
    return { ok: true, roomId, token };
  }

  // Room이 호출: 방장이 설정을 바꿨다 (상대가 입장하기 전에만 가능). 목록/초대 화면에 보이는 값을 맞춘다.
  updateSettings(roomId: string, settings: Settings, rev: number) {
    this.run('UPDATE rooms SET settings = ?, settings_rev = ? WHERE id = ? AND settings_rev < ?', JSON.stringify(settings), rev, roomId, rev);
  }

  // Room이 호출: 방장이 시작을 눌러 드래프트가 시작됐다. 만료 시각을 제한 시간에 맞춘다.
  async markDrafting(roomId: string, settings: Settings) {
    this.run('UPDATE rooms SET status = ?, expires_at = ? WHERE id = ?', 'drafting', draftExpiry(Date.now(), settings), roomId);
    await this.armAlarm();
  }

  // Room이 호출: 상대가 스스로 나갔거나 오래 접속하지 않아 빠졌다 -> 다시 상대를 기다리는 방으로
  releaseGuest(roomId: string) {
    this.run(
      "UPDATE rooms SET guest = NULL, status = 'waiting', expires_at = ? WHERE id = ? AND status = 'lobby'",
      Date.now() + WAIT_MAX_MS + LOBBY_SLACK_MS, roomId,
    );
  }

  // Room이 호출: 로비에서 방장이 나가 상대가 방장이 됐다 -> 방장 ID 를 맞바꾸고 다시 상대를 기다리는 방으로.
  // 비공개 방이면 새 초대 키로 바꾼다. (host = guest 는 한 UPDATE 안에서 갱신 전 값을 쓰므로 안전하다)
  transferHost(roomId: string, inviteKey: string | null) {
    this.run(
      "UPDATE rooms SET host = guest, guest = NULL, status = 'waiting', invite_key = ?, expires_at = ? WHERE id = ? AND status = 'lobby' AND guest IS NOT NULL",
      inviteKey, Date.now() + WAIT_MAX_MS + LOBBY_SLACK_MS, roomId,
    );
  }

  // 방 한 개의 공개 정보 (초대 링크 확인 화면용). 초대 키는 절대 포함하지 않는다.
  getRoom(roomId: string): RoomInfo | null {
    if (!ROOM_ID_RE.test(roomId)) return null;
    const r = this.q<Row>("SELECT * FROM rooms WHERE id = ? AND mode = 'custom' AND expires_at > ?", roomId, Date.now())[0];
    return r ? toInfo(r) : null;
  }

  // 메인 페이지 방 목록: 공개/비공개 모두 포함 (비공개는 클라이언트에서 클릭 불가로 표시). 초대 키는 포함하지 않는다.
  listRooms(): { now: number; rooms: RoomInfo[] } {
    this.prune();
    const rows = this.q<Row>(
      "SELECT * FROM rooms WHERE mode = 'custom' AND expires_at > ? ORDER BY (status = 'waiting') DESC, created_at DESC LIMIT ?",
      Date.now(), LIST_LIMIT,
    );
    return { now: Date.now(), rooms: rows.map(toInfo) };
  }

  // Room이 호출: 드래프트 종료 / 방 닫힘 / 만료
  releaseRoom(roomId: string) {
    this.run('DELETE FROM rooms WHERE id = ?', roomId);
  }

  // ---------------------------------------------------------------- 정리

  async alarm() {
    this.prune();
    await this.armAlarm();
  }

  private prune() {
    this.run('DELETE FROM rooms WHERE expires_at <= ?', Date.now());
  }

  private async armAlarm() {
    const { next } = this.q<{ next: number | null }>('SELECT MIN(expires_at) AS next FROM rooms')[0];
    if (next != null) await this.ctx.storage.setAlarm(Math.max(next, Date.now()) + 1000);
  }
}

function toInfo(r: Row): RoomInfo {
  let settings: Settings = DEFAULT_SETTINGS;
  if (r.settings) { try { settings = parseSettings(JSON.parse(r.settings)) ?? DEFAULT_SETTINGS; } catch { /* 기존 규칙으로 표시 */ } }
  const status = r.status === 'waiting' ? 'waiting' : r.status === 'lobby' ? 'lobby' : 'drafting';
  return { id: r.id, name: r.name, isPublic: !!r.is_public, status, createdAt: r.created_at, settings };
}
