// 사용법: node scripts/download-images.mjs [옵션]
//   --limit N     앞에서 N장만 받기 (처음에는 --limit 20 으로 시험해 보세요)
//   --rate N      초당 요청 수 (기본 8. YGOPRODeck API 한도가 초당 20회이므로 그 절반 이하로 유지)
//   --small       작은 이미지(cards_small) 받기. 기본은 원본 크기(cards, 421x614)
//   --webp        WebP로 변환해서 저장 (npm i -D sharp 필요). 용량이 약 1/3 수준으로 줄어듦
//   --width N     --webp 와 함께 쓰면 가로 N px 로 줄여 저장 (예: 421 → 한 장 약 25~35KB)
//   --out DIR     저장 폴더 (기본 ../ygo-img/img  ← 이미지 서버 프로젝트)
//
// 입력: public/cards.json  ({ "<id>": { code: <패스코드>, ... } })
// 출력: <out>/<id>.jpg 또는 <id>.webp   ← 파일명은 cards.json 의 id (imageUrl(id) 와 동일)
//
// - 이미 받은 파일은 건너뛰므로, 중단돼도 다시 실행하면 이어서 받습니다.
// - 429/403 이 나오면 차단 위험이 있으므로 즉시 중단합니다.
// - 받지 못한 카드는 data/image-failures.json 에 기록합니다.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => args.includes(`--${n}`);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };

const RATE = Number(opt('rate', 8));
const LIMIT = Number(opt('limit', Infinity));
const OUT = opt('out', '../ygo-img/img');
const BASE = process.env.IMG_BASE ?? 'https://images.ygoprodeck.com/images';
const SRC_DIR = flag('small') ? 'cards_small' : 'cards';
const WEBP = flag('webp');
const WIDTH = Number(opt('width', 0));
const EXT = WEBP ? 'webp' : 'jpg';
const MAX_INFLIGHT = 8;

let sharp = null;
if (WEBP) {
  try { sharp = (await import('sharp')).default; }
  catch { console.error('--webp 에는 sharp 가 필요합니다: npm i -D sharp'); process.exit(1); }
}

const cards = JSON.parse(readFileSync('public/cards.json', 'utf8'));
const entries = Object.entries(cards).map(([id, c]) => [id, c.code]).slice(0, LIMIT);
mkdirSync(OUT, { recursive: true });
mkdirSync('data', { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stats = { done: 0, skipped: 0, failed: 0 };
const failures = [];
let abort = null;

async function fetchImage(code) {
  const url = `${BASE}/${SRC_DIR}/${code}.jpg`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url);
      if (res.status === 429 || res.status === 403) throw Object.assign(new Error(`HTTP ${res.status}`), { fatal: true });
      if (res.status === 404) throw Object.assign(new Error('HTTP 404'), { noRetry: true });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (!(res.headers.get('content-type') ?? '').startsWith('image/')) throw new Error('이미지가 아닌 응답');
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 500) throw new Error(`응답이 너무 작음 (${buf.length}B)`);
      return buf;
    } catch (e) {
      if (e.fatal || e.noRetry || attempt === 3) throw e;
      await sleep(500 * 2 ** attempt); // 1s, 2s 백오프
    }
  }
}

async function handle(id, code) {
  const file = join(OUT, `${id}.${EXT}`);
  if (existsSync(file)) { stats.skipped++; return; }
  try {
    let buf = await fetchImage(code);
    if (sharp) buf = await (WIDTH ? sharp(buf).resize({ width: WIDTH, withoutEnlargement: true }) : sharp(buf)).webp({ quality: 80 }).toBuffer();
    writeFileSync(`${file}.tmp`, buf);
    renameSync(`${file}.tmp`, file); // 중간에 끊겨도 깨진 파일이 남지 않게
    stats.done++;
  } catch (e) {
    if (e.fatal) { abort = `${e.message} — 차단 위험이 있어 중단합니다. 잠시 뒤 --rate 를 낮춰 다시 실행하세요.`; return; }
    stats.failed++;
    failures.push({ id, code, error: e.message });
  }
}

const inflight = new Set();
const interval = 1000 / RATE;
let n = 0;
for (const [id, code] of entries) {
  if (abort) break;
  if (existsSync(join(OUT, `${id}.${EXT}`))) { stats.skipped++; continue; } // 건너뛰기는 대기 없이
  while (inflight.size >= MAX_INFLIGHT) await Promise.race(inflight);
  const p = handle(id, code).finally(() => inflight.delete(p));
  inflight.add(p);
  if (++n % 200 === 0) console.log(`진행: 받음 ${stats.done} / 건너뜀 ${stats.skipped} / 실패 ${stats.failed} (전체 ${entries.length})`);
  await sleep(interval);
}
await Promise.all(inflight);

writeFileSync('data/image-failures.json', JSON.stringify(failures, null, 2));
console.log(`완료: 받음 ${stats.done}, 건너뜀 ${stats.skipped}, 실패 ${stats.failed} → ${OUT}/`);
if (failures.length) console.log('실패 목록: data/image-failures.json');
if (abort) { console.error(abort); process.exit(2); }
