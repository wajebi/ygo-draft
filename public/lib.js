// 클라이언트 공용 유틸

// 카드 번호 -> 이미지 URL (예: 10564 -> .../1/5/64_1.png, 7166 -> .../0/71/66_1.png)
export function imageUrl(id) {
  const a = Math.floor(id / 10000);
  const b = Math.floor((id % 10000) / 100);
  const c = id % 100;
  return `https://artworks-en-n.ygoresources.com/${a}/${b}/${c}_1.png`;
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
