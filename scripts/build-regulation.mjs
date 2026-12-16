// 사용법: npm run build:regulation                         (금제 API에서 OCG/TCG/MD 최신본을 모두 받아 저장)
//        node scripts/build-regulation.mjs md              (MD 만 새로 받고 나머지는 기존 스냅샷 유지)
//        node scripts/build-regulation.mjs md=<md.json>    (이미 받아 둔 파일로 만들기. 형식=파일 을 여러 개 줘도 된다)
// 형식: ocg / tcg / md (마스터 듀얼). 무금제(all)는 금지 카드가 없으므로 스냅샷이 필요 없다.
// 출력: src/regulation.json = { ocg: { date, forbidden: [konami_id...] }, tcg: { ... }, md: { ... } }
//   배포에 포함되는 '스냅샷'이다. 서버는 평소에는 API에서 최신본을 받아 쓰고, 받지 못하면 이 스냅샷을 쓴다.
// 금제 데이터: { date, regulation: { "<konami_id>": 0 | 1 | 2 } }  (0 금지 / 1 제한 / 2 준제한 / 목록에 없으면 3장)
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BASE = 'https://dawnbrandbots.github.io/yaml-yugi-limit-regulation';
const PATH = { ocg: 'ocg', tcg: 'tcg', md: 'master-duel' }; // 형식 -> API 경로
const OUT = 'src/regulation.json';

// 인자: "md" (받아오기) 또는 "md=파일" (파일 사용). 인자가 없으면 전부 받아온다.
const args = process.argv.slice(2);
const jobs = new Map();
for (const a of args) {
  const [format, file] = a.split('=');
  if (!(format in PATH)) throw new Error(`알 수 없는 형식: ${format} (ocg / tcg / md)`);
  jobs.set(format, file);
}
if (jobs.size === 0) for (const f of Object.keys(PATH)) jobs.set(f, undefined);

async function load(format, file) {
  const text = file ? readFileSync(file, 'utf8') : await (await fetch(`${BASE}/${PATH[format]}/current.vector.json`)).text();
  const { date, regulation } = JSON.parse(text);
  const forbidden = Object.entries(regulation).filter(([, limit]) => limit === 0).map(([id]) => Number(id)).sort((a, b) => a - b);
  if (!date || forbidden.length < 50) throw new Error(`${format}: 금제 데이터가 비정상입니다 (금지 ${forbidden.length}장)`);
  console.log(`${format.toUpperCase()} ${date} 기준: 금지 ${forbidden.length}장`);
  return { date, forbidden };
}

const out = existsSync(OUT) ? JSON.parse(readFileSync(OUT, 'utf8')) : {};
for (const [format, file] of jobs) out[format] = await load(format, file);
for (const f of Object.keys(PATH)) if (!out[f]) throw new Error(`${f} 스냅샷이 없습니다. npm run build:regulation 으로 전부 받아 주세요.`);
writeFileSync(OUT, JSON.stringify({ ocg: out.ocg, tcg: out.tcg, md: out.md }));
