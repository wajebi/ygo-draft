// 사용법: node scripts/make-passcodes.mjs [입력파일] [출력파일]
// 입력: https://db.ygoprodeck.com/api/v7/cardinfo.php?misc=yes 로 받은 JSON (misc=yes 필수!)
// 출력: { "<konami_id>": <passcode>, ... }  (기본 data/passcodes.json)
import { readFileSync, writeFileSync } from 'node:fs';

const [input = 'data/cardinfo.json', output = 'data/passcodes.json'] = process.argv.slice(2);
const { data } = JSON.parse(readFileSync(input, 'utf8'));

const map = {};
let noKonami = 0, conflicts = 0;
for (const c of data) {
  const kid = c.misc_info?.[0]?.konami_id;
  if (!kid) { noKonami++; continue; }
  if (map[kid] && map[kid] !== c.id) { conflicts++; console.warn(`중복 konami_id ${kid}: ${map[kid]} / ${c.id}`); continue; }
  map[kid] = c.id; // c.id = 카드 패스코드(.ydk 에 들어가는 번호)
}

writeFileSync(output, JSON.stringify(map));
console.log(`매핑 ${Object.keys(map).length}개 (konami_id 없음 ${noKonami}, 중복 ${conflicts}) -> ${output}`);
if (!data.some((c) => c.misc_info)) console.error('경고: misc_info가 없습니다. URL에 ?misc=yes 를 붙여 다시 받으세요.');
