import { LDONG_TO_SIGUNGU } from '../constants/sigungu.js'

/** 시군별 방문자 합계 — api/bigdata.ts 의 DataLab 응답을 이 형태로 집계한다. */
export interface RegionVisit {
  sigunguCode: number
  /** 외지인+외국인 방문자 합계 (대표 주간 누계, 일 net 기준) */
  visitors: number
  /** 그중 외국인 합계 */
  foreign?: number
  /** 같은 주간의 주말(토·일) 하루 평균 · 평일 하루 평균 */
  weekendAvg?: number
  weekdayAvg?: number
  /** 직전 달 같은 주간 합계 — "지난달보다" */
  prevVisitors?: number
  /** 작년, 지금과 같은 달의 같은 주간 합계 — 계절을 맞춘 비교 */
  lastYearVisitors?: number
}

/**
 * 데이터랩 일자별 행(전국) → 경북 시·군별 집계. 브라우저 직접 호출과 서버 적재가 같은 계산을 쓴다.
 * 인구에 비례해 쏠리는 현지인(touDivCd=1)은 빼야 관광 신호에 가깝다 — 외지인(2)+외국인(3)만.
 * ponytail: 평일 평균에 공휴일이 섞인다(요일 코드만 본다). 공휴일 달력을 붙이면 분리할 수 있다.
 */
export function aggregateVisits(rows: Record<string, string | undefined>[]): RegionVisit[] {
  const acc = new Map<number, { total: number; foreign: number; weekend: number; weekday: number }>()
  const weekendDays = new Set<string>()
  const weekdayDays = new Set<string>()
  for (const it of rows) {
    const code = LDONG_TO_SIGUNGU[it.signguCode ?? '']
    if (!code) continue // 경북(47xxx) 외 또는 포항 통합코드(47110) 제외
    if (it.touDivCd !== '2' && it.touDivCd !== '3') continue
    const n = Number(it.touNum ?? 0)
    if (!Number.isFinite(n) || n <= 0) continue
    const isWeekend = it.daywkDivCd === '6' || it.daywkDivCd === '7' // 1=월 … 6=토 7=일
    if (it.baseYmd && it.daywkDivCd) (isWeekend ? weekendDays : weekdayDays).add(it.baseYmd)
    const a = acc.get(code) ?? { total: 0, foreign: 0, weekend: 0, weekday: 0 }
    a.total += n
    if (it.touDivCd === '3') a.foreign += n
    if (isWeekend) a.weekend += n
    else a.weekday += n
    acc.set(code, a)
  }
  const split = weekendDays.size > 0 && weekdayDays.size > 0
  return [...acc.entries()]
    .map(([sigunguCode, a]) => ({
      sigunguCode,
      visitors: Math.round(a.total),
      foreign: Math.round(a.foreign),
      ...(split
        ? { weekendAvg: Math.round(a.weekend / weekendDays.size), weekdayAvg: Math.round(a.weekday / weekdayDays.size) }
        : {}),
    }))
    .sort((a, b) => b.visitors - a.visitors)
}

/** 비교할 두 달(YYYYMM) — 기준월의 직전 달, 그리고 작년의 '지금과 같은 달'. */
export function comparisonYms(baseYm: string, now: Date = new Date()): { prev: string; lastYear: string } {
  const ym = (y: number, m0: number) => {
    const d = new Date(Date.UTC(y, m0, 1))
    return `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  }
  return { prev: ym(Number(baseYm.slice(0, 4)), Number(baseYm.slice(4)) - 2), lastYear: ym(now.getFullYear() - 1, now.getMonth()) }
}

/** 비교 달 집계를 기준 집계에 붙인다. 못 받은 달은 비워 둔다(화면에서 생략). */
export function withComparisons(base: RegionVisit[], prev?: RegionVisit[], lastYear?: RegionVisit[]): RegionVisit[] {
  const of = (xs: RegionVisit[] | undefined, code: number) => xs?.find((x) => x.sigunguCode === code)?.visitors
  return base.map((v) => ({ ...v, prevVisitors: of(prev, v.sigunguCode), lastYearVisitors: of(lastYear, v.sigunguCode) }))
}

/**
 * 데이터랩 실방문자 데이터 → 시군별 "한적함 보너스"(0~1).
 * 코스엔진·Slow Index 의 숨은지역 점수를 실제 외지인·외국인 방문자수로 매긴다 —
 * 방문자가 적은 시군일수록 1에 가깝다. 이것이 한적함의 유일한 근거다.
 * 데이터가 없으면 boostMap 이 비고 호출부는 보너스 없이(모든 시군 동일하게) 간다 —
 * 추정 가중치를 만들어 순위를 지어내지 않는다.
 *
 * 순수 상태 모듈 — 데이터를 가져오는 loadVisitorBoost 는 api/bigdata.ts 에 있다. 코스 엔진이 이 모듈을
 * import 하고 서버(api/course.ts)에서도 실행되므로, axios 를 쓰는 api 모듈을 여기서 끌고 오지 않는다.
 * 서버는 api/course.ts 가 적재분(region_visits)을 읽어 setVisitorBoost 로 넣어 준다.
 */

let boostMap: Map<number, number> | null = null
let baseYm: string | undefined

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/**
 * 방문자수 → 0~1 한적함 보너스. 방문자수는 수십만~백만대까지 자릿수 차가 커
 * 로그 스케일로 min-max 정규화한 뒤 역전(1 - norm)한다. 가장 붐비는 시군 ≈ 0, 가장 한적 ≈ 1.
 */
export function buildVisitorBoost(visits: RegionVisit[]): Map<number, number> {
  const map = new Map<number, number>()
  const valid = visits.filter((v) => v.visitors > 0)
  if (valid.length < 2) return map
  const logs = valid.map((v) => Math.log10(v.visitors))
  const min = Math.min(...logs)
  const max = Math.max(...logs)
  const span = max - min || 1
  for (const v of valid) {
    const norm = (Math.log10(v.visitors) - min) / span // 0(한적)~1(붐빔)
    map.set(v.sigunguCode, round2(1 - norm))
  }
  return map
}

/** 로드된 방문자 데이터를 모듈 캐시에 반영 (api/bigdata.ts 의 loadVisitorBoost 가 호출). */
export function setVisitorBoost(visits: RegionVisit[], ym?: string): void {
  if (visits.length < 2) return
  boostMap = buildVisitorBoost(visits)
  baseYm = ym
}

/** 이미 로드돼 있는지 — loadVisitorBoost 의 중복 호출 방지용. */
export function hasVisitorBoost(): boolean {
  return boostMap !== null
}

/** 데이터랩 기반 한적함 보너스. 미로드면 undefined → 호출부가 보너스 없이 진행한다. */
export function visitorBoostFor(sigunguCode: number): number | undefined {
  return boostMap?.get(sigunguCode)
}

/**
 * 한적 순위 (1 = 가장 한적) + 순위 산출에 포함된 시군 수.
 * DataLab 미로드/미구독 또는 해당 시군 데이터 없음 → undefined (호출부 숨김).
 */
export function quietRankFor(
  sigunguCode: number,
): { rank: number; total: number } | undefined {
  if (!boostMap || boostMap.size === 0) return undefined
  const boost = boostMap.get(sigunguCode)
  if (boost === undefined) return undefined
  let rank = 1
  for (const v of boostMap.values()) if (v > boost) rank++
  return { rank, total: boostMap.size }
}

/** 코스 점수에 DataLab 실데이터가 반영되고 있는지 — UI 출처 표기용. */
export function isVisitorDataActive(): boolean {
  return boostMap !== null && boostMap.size > 0
}

/** 반영된 데이터의 기준 연월(YYYYMM) — 출처 표기용. */
export function visitorDataBaseYm(): string | undefined {
  return baseYm
}
