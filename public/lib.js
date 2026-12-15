// 클라이언트 공용 유틸

// 이미지 서버(ygo-img 워커) 주소. 배포 후 나오는 주소로 바꾸세요. (끝에 / 없이)
// 나중에 커스텀 도메인(예: https://img.example.com)을 붙이면 이 한 줄만 고치면 됩니다.
export const IMG_BASE = 'https://ygo-img.0n0.workers.dev';

// 카드 번호 -> 이미지 URL (예: 4007 -> <IMG_BASE>/4007.webp)
// ygo-img 의 img/ 폴더가 워커의 루트로 서빙되므로 경로에 "img/" 는 들어가지 않는다.
export function imageUrl(id) {
  return `${IMG_BASE}/${id}.webp`;
}

// .ydk 는 공식 DB 번호(id)가 아니라 카드 패스코드(code)를 사용한다.
export function toYdk(deck, cards) {
  const code = (id) => cards[id].code;
  return [
    '#created by YGO Draft',
    '#main', ...deck.main.map(code),
    '#extra', ...deck.extra.map(code),
    '!side', '',
  ].join('\r\n');
}

export function downloadYdk(deck, cards, filename = 'draft.ydk') {
  const url = URL.createObjectURL(new Blob([toYdk(deck, cards)], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}

// 선·후공 결과 문구. turn = { first, by, chooser }, names = [좌석0 이름, 좌석1 이름]
export function turnSummary(turn, names) {
  const who = turn.chooser == null ? null : names[turn.chooser];
  const reason = {
    choice: `${who} 직접 선택`,
    timeout: `${who} 선택 시간 초과 · 서버가 무작위로 결정`,
    tie: '두 플레이어가 동시에 완료 · 서버가 무작위로 결정',
    late: '두 플레이어 모두 제한 시간 초과 · 서버가 무작위로 결정',
  }[turn.by];
  return { first: names[turn.first], reason };
}

// 상대 시간 표기 (예: "12분 전")
export function ago(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 1) return '방금 전';
  if (m < 60) return `${m}분 전`;
  return `${Math.floor(m / 60)}시간 전`;
}
