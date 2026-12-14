import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
import { ARCHIVE_TTL_MS, type Deck, type Turn } from './draft';

export interface ArchiveEntry {
  id: string;                      // roomId (64자리 hex)
  endedAt: number;
  decks: [Deck, Deck];             // [플레이어 1 덱, 플레이어 2 덱]
  turn: Turn;
  preview: [number[], number[]];   // 목록 썸네일용 (각 플레이어의 첫 라운드 선택 카드)
}
export type ArchiveSummary = Omit<ArchiveEntry, 'decks'>;
export type ArchiveDetail = Omit<ArchiveEntry, 'preview'>;

const LIST_LIMIT = 100;

// 전역 싱글턴. 종료된 방의 공개 결과를 24시간 동안만 보관한다.
// (Room 자체도 24시간 뒤 스스로 삭제되지만, 목록/조회는 이 DO가 담당)
export class Archive extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS rooms (
         id TEXT PRIMARY KEY,
         ended_at INTEGER NOT NULL,
         summary TEXT NOT NULL,
         decks TEXT NOT NULL
       )`,
    );
    ctx.storage.sql.exec('CREATE INDEX IF NOT EXISTS rooms_ended ON rooms(ended_at)');
  }

  // Room이 RPC로 호출
  async add(e: ArchiveEntry) {
    const { decks, ...summary } = e;
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO rooms (id, ended_at, summary, decks) VALUES (?, ?, ?, ?)',
      e.id, e.endedAt, JSON.stringify(summary), JSON.stringify(decks),
    );
    this.prune();
    await this.armAlarm();
  }

  async list(): Promise<ArchiveSummary[]> {
    this.prune();
    return this.ctx.storage.sql
      .exec<{ summary: string }>('SELECT summary FROM rooms ORDER BY ended_at DESC LIMIT ?', LIST_LIMIT)
      .toArray()
      .map((r) => JSON.parse(r.summary));
  }

  async get(id: string): Promise<ArchiveDetail | null> {
    const rows = this.ctx.storage.sql
      .exec<{ summary: string; decks: string }>(
        'SELECT summary, decks FROM rooms WHERE id = ? AND ended_at > ?',
        id, Date.now() - ARCHIVE_TTL_MS,
      )
      .toArray();
    if (!rows.length) return null;
    const { preview, ...rest } = JSON.parse(rows[0].summary) as ArchiveSummary;
    return { ...rest, decks: JSON.parse(rows[0].decks) };
  }

  // 만료 시각에 맞춰 깨어나 오래된 항목 삭제
  async alarm() {
    this.prune();
    await this.armAlarm();
  }

  private prune() {
    this.ctx.storage.sql.exec('DELETE FROM rooms WHERE ended_at <= ?', Date.now() - ARCHIVE_TTL_MS);
  }

  private async armAlarm() {
    const { oldest } = this.ctx.storage.sql
      .exec<{ oldest: number | null }>('SELECT MIN(ended_at) AS oldest FROM rooms')
      .one();
    if (oldest != null) await this.ctx.storage.setAlarm(oldest + ARCHIVE_TTL_MS + 1000);
  }
}
