// 사용법: data/cards/ 폴더에 카드별 JSON(4011.json, 4020.json ...)을 넣고,
//   data/passcodes.json ({ "10564": 51985033, ... }) 준비 후
//   npm run build:pool
// 출력: src/pool.json (서버용, ID만) / public/cards.json (클라이언트용, 카드 상세 + passcode)
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';

const CARDS_DIR = 'data/cards';
const cards = readdirSync(CARDS_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(`${CARDS_DIR}/${f}`, 'utf8')))
  .filter((c) => c && typeof c.id === 'number'); // 카드가 아닌 JSON은 무시
console.log(`카드 파일 ${cards.length}개 읽음`);
const passcodes = JSON.parse(readFileSync('data/passcodes.json', 'utf8'));

const EXTRA_TYPES = new Set(['융합', '싱크로', '엑시즈', '링크']);

// ★ 드래프트에 쓸 카드 범위는 여기서 정의하세요 (세트, 출시 시기, 금제 등)
const inRange = (c) => c.id >= 4007 && c.id <= 23564;

const isToken = (c) => c.properties?.includes('토큰');
const isExtra = (c) => c.type === 'monster' && c.properties?.some((p) => EXTRA_TYPES.has(p));

const main = [], extra = [], details = {};
for (const c of cards) {
  if (!inRange(c) || isToken(c)) continue;
  const code = passcodes[c.id];
  if (!code) { console.warn(`passcode 없음: ${c.id} ${c.name}`); continue; }
  (isExtra(c) ? extra : main).push(c.id);
  details[c.id] = { ...c, code };
}

writeFileSync('src/pool.json', JSON.stringify({ main, extra }));
writeFileSync('public/cards.json', JSON.stringify(details));
console.log(`main ${main.length}장, extra ${extra.length}장`);
