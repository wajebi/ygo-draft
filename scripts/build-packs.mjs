// 사용법: npm run build:packs [cardinfo 파일] [cardsets 파일]
//   기본값: data/cardinfo.json  data/cardsets.json
// 입력
//   cardinfo : https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes   (misc=yes 필수: konami_id 가 들어 있다. make-passcodes 와 같은 파일)
//   cardsets : https://db.ygoprodeck.com/api/v7/cardsets.php             ([{ set_name, set_code, num_of_cards, tcg_date, ... }])
// 출력: src/packs.json = { sets: [{ id, name, code, date, cards: [konami_id...] }] }
//   - cards 는 '드래프트 카드 풀(src/pool.json)'에 있는 카드만 담는다. (풀에 없는 카드는 어차피 나오지 않는다)
//   - 카드가 하나도 없는 팩은 제외한다.
//   - id 는 팩 이름의 해시(6자리 36진수)다. 다시 빌드해도 같은 이름이면 같은 id 라서, 저장된 방 설정/공유 링크가 깨지지 않는다.
import { readFileSync, writeFileSync } from 'node:fs';

const [infoFile = 'data/cardinfo.json', setsFile = 'data/cardsets.json'] = process.argv.slice(2);
const { data } = JSON.parse(readFileSync(infoFile, 'utf8'));
const setList = JSON.parse(readFileSync(setsFile, 'utf8'));
const pool = JSON.parse(readFileSync('src/pool.json', 'utf8'));
const inPool = new Set([...pool.main, ...pool.extra]);

// 팩 이름 -> 소속 카드(konami_id). card_sets[].set_name 이 cardsets.php 의 set_name 과 같다.
const members = new Map();
let noKonami = 0;
for (const c of data) {
  const kid = c.misc_info?.[0]?.konami_id;
  if (!kid) { noKonami++; continue; }
  if (!inPool.has(kid)) continue;
  for (const s of c.card_sets ?? []) {
    if (!members.has(s.set_name)) members.set(s.set_name, new Set());
    members.get(s.set_name).add(kid);
  }
}

// FNV-1a 32비트 -> 36진수 6자리
function hashId(name) {
  let h = 0x811c9dc5;
  for (const ch of new TextEncoder().encode(name)) { h ^= ch; h = Math.imul(h, 0x01000193) >>> 0; }
  return (h % 36 ** 6).toString(36).padStart(6, '0');
}

const meta = new Map(setList.map((s) => [s.set_name, s]));
const sets = [], ids = new Map();
for (const [name, cards] of members) {
  const m = meta.get(name);
  if (!m) console.warn(`cardsets 에 없는 팩: ${name} (카드 ${cards.size}장) - 그래도 포함합니다`);
  const id = hashId(name);
  if (ids.has(id)) throw new Error(`팩 id 충돌: "${name}" / "${ids.get(id)}" - hashId 를 늘려 주세요`);
  ids.set(id, name);
  sets.push({ id, name, code: m?.set_code ?? '', date: m?.tcg_date ?? '', cards: [...cards].sort((a, b) => a - b) });
}
sets.sort((a, b) => (b.date || '').localeCompare(a.date || '') || a.name.localeCompare(b.name));

writeFileSync('src/packs.json', JSON.stringify({ sets }));
const total = sets.reduce((n, s) => n + s.cards.length, 0);
console.log(`팩 ${sets.length}개 (cardsets 목록 ${setList.length}개 중 풀에 카드가 있는 것), 소속 카드 합계 ${total}건 -> src/packs.json`);
if (noKonami) console.log(`konami_id 없는 카드 ${noKonami}장은 건너뜀`);
