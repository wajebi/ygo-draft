// 사용법: npm run build:goat
// GOAT(게이트볼, 2005.3) 금제 스냅샷 만들기. 출력: src/goat.json = { date, cutoff, banned: [konami_id...] }
//   banned : 당시 금지 카드 (아래 BANNED 이름 -> public/cards.json 에서 konami_id 로 변환)
//   cutoff : 당시 마지막 카드(고고한 격투가)의 konami_id. 이보다 큰 카드는 전부 금지로 본다. (konami_id 는 출시 순서대로 매겨진다)
// 제한/준제한 카드는 드래프트 풀에 카드마다 한 장뿐이라 적용할 필요가 없어 넣지 않았다.
import { readFileSync, writeFileSync } from 'node:fs';

const LAST_CARD = '고고한 격투가';
const BANNED = ['파이버 포드', '마도 사이언티스트', '처형인-마큐라', '카오스 엠페러 드래곤 -종언-', '검은 숲의 마녀', '야타 까마귀', '고통의 선택',
  '마음의 변화', '악몽의 신기루', '나비의 단검-엘마', '강인한 파수병', '압수', '죽은 자의 소생', '블랙홀', '번개', '해피의 깃털', '제육감', '왕궁의 칙명'];

const norm = (s) => s.normalize('NFKC').replace(/\s+/g, ' ').trim(); // 전각 하이픈(－) 등을 맞춘다
const byName = new Map();
for (const [id, c] of Object.entries(JSON.parse(readFileSync('public/cards.json', 'utf8')))) {
  const k = norm(c.name);
  if (!byName.has(k)) byName.set(k, []);
  byName.get(k).push(Number(id));
}
const find = (name) => byName.get(norm(name)) ?? [];

const cut = find(LAST_CARD);
if (cut.length !== 1) throw new Error(`기준 카드 "${LAST_CARD}" 를 하나로 찾지 못했습니다: ${cut}`);
const banned = [];
for (const n of BANNED) {
  const ids = find(n);
  if (!ids.length) console.warn(`카드 풀에 없음(건너뜀): ${n}`);
  banned.push(...ids);
}
banned.sort((a, b) => a - b);
writeFileSync('src/goat.json', JSON.stringify({ date: '2005-03-01', cutoff: cut[0], banned }));
console.log(`GOAT: 기준 카드 ${LAST_CARD}=${cut[0]}, 금지 ${banned.length}장`);
