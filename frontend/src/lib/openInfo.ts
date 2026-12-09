const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토']

/**
 * 확인된 휴무 여부 — 휴무일 문구에 요일이 분명히 적혀 있을 때만 true/false 를 낸다.
 * 정보가 없거나 날짜를 특정할 수 없는 문구("첫째 주 월요일", "격주")는 undefined = 확인 필요. 값을 지어내지 않는다.
 * ponytail: 요일 휴무만 읽는다. 명절·임시 휴무·"월~수" 같은 범위 표기는 해석하지 않으므로 필요해지면 여기에 더한다.
 * @param ymd YYYYMMDD
 */
export function closedOn(restDate: string | undefined, ymd: string): boolean | undefined {
  if (!restDate) return undefined
  const s = restDate.replace(/<[^>]*>/g, ' ')
  if (/연중\s*무휴|휴무\s*없음/.test(s)) return false
  // "3월·11월 2번째 월요일"처럼 특정 주·특정 달만 쉬는 문구는 날짜를 특정하지 않는다.
  if (/첫|둘째|셋째|넷째|마지막|격주|번째|째s*주|d+s*월(?!요)/.test(s)) return undefined
  const days = [...s.matchAll(/([일월화수목금토])요일/g)].map((m) => WEEKDAYS.indexOf(m[1]))
  if (/주말/.test(s)) days.push(0, 6)
  if (days.length === 0) return undefined
  const weekday = new Date(Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8))).getUTCDay()
  return days.includes(weekday)
}

/** 여행 n일차(1부터)의 날짜 — YYYYMMDD */
export function ymdOfDay(startIso: string, day: number): string {
  return new Date(Date.parse(startIso) + (day - 1) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')
}
