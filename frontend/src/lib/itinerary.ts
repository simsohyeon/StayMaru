import type { Course, CourseItem, DateRange, Place, TripDuration } from '../types/domain.js'
import { haversineKm } from './geo.js'

/**
 * 코스 → 날짜별 일정표 분할.
 *
 * 규칙:
 *  1) 일수 = 당일 1 / 1박2일 2 / 2박3일 3 / custom 은 dateRange 박수+1 (1~7로 클램프).
 *  2) 숙박 카테고리(hanok/templestay)는 그 날의 마지막 일정 — 숙박을 만나면 하루를 닫는다.
 *  3) 숙박 앵커가 없으면 장소 수를 일수로 균등 분할(앞쪽부터 ceil).
 *  4) 남은 날마다 최소 1곳은 보장 — 마지막 날이 비지 않도록 분할을 미룬다.
 *
 * 표시 전용 분할이며 코스 데이터 자체(순서/거리)는 건드리지 않는다.
 * 뒤 날짜 첫 장소의 distanceFromPrevKm 은 "전날 마지막 → 오늘 첫" 이동으로 그 날 소계에 포함.
 */
export interface DayPlan {
  /** 1-based 일차 */
  day: number
  items: CourseItem[]
  /** 이 날의 이동 거리 소계(km, 반올림 1자리) */
  distanceKm: number
}

export const LODGING = new Set(['hanok', 'templestay'])

/** 여행 일수. custom 은 dateRange 로 계산, 없으면 2일 폴백. */
export function daysOf(duration: TripDuration, dateRange?: DateRange): number {
  switch (duration) {
    case 'day':
      return 1
    case '1n2d':
      return 2
    case '2n3d':
      return 3
    case 'custom': {
      if (!dateRange) return 2
      const ms = Date.parse(dateRange.end) - Date.parse(dateRange.start)
      if (Number.isNaN(ms)) return 2
      const nights = Math.max(0, Math.round(ms / 86_400_000))
      return Math.min(7, Math.max(1, nights + 1))
    }
  }
}

export function splitIntoDays(course: Course): DayPlan[] {
  const items = course.items
  const totalDays = Math.min(daysOf(course.duration, course.dateRange), Math.max(1, items.length))
  if (items.length === 0) return []
  if (totalDays <= 1) {
    return [{ day: 1, items: [...items], distanceKm: sumKm(items) }]
  }

  // 사용자가 드래그로 일차를 정했으면 quota 를 적용하지 않는다 — 한 날에 몇 곳을
  // 두든 그대로 따른다. 값이 없는 항목(찜에서 방금 추가 등)은 앞 항목을 잇는다.
  if (items.some((it) => it.day != null)) {
    const plans: DayPlan[] = []
    let cur: CourseItem[] = []
    let curKey: number | undefined
    for (const it of items) {
      const key = it.day ?? curKey ?? 1
      if (curKey === undefined) curKey = key
      if (key !== curKey) {
        plans.push({ day: plans.length + 1, items: cur, distanceKm: sumKm(cur) })
        cur = []
        curKey = key
      }
      cur.push(it)
    }
    if (cur.length > 0) plans.push({ day: plans.length + 1, items: cur, distanceKm: sumKm(cur) })
    // 일수를 넘기면 마지막 날에 합친다 — 2박3일 코스에 DAY 4 가 생기지 않게.
    while (plans.length > totalDays) {
      const tail = plans.pop()!
      const last = plans[plans.length - 1]
      last.items = [...last.items, ...tail.items]
      last.distanceKm = sumKm(last.items)
    }
    return plans
  }

  const plans: DayPlan[] = []
  let cur: CourseItem[] = []
  let startIdx = 0 // 현재 날의 첫 item 인덱스 — quota 계산 기준

  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    cur.push(it)

    const dayNo = plans.length + 1
    const isLastDay = dayNo === totalDays
    if (isLastDay) continue // 마지막 날 — 남은 전부

    const remainingAfter = items.length - (i + 1)
    const remainingDays = totalDays - dayNo // 오늘을 닫은 뒤 남는 날 수
    if (remainingAfter < remainingDays) continue // 남은 날 최소 1곳 보장 불가 → 더 담는다

    // 오늘 시작 시점 기준 균등 quota (숙박 없을 때의 기본 분할선)
    const quota = Math.ceil((items.length - startIdx) / (totalDays - dayNo + 1))
    const lodgingHere = LODGING.has(it.place.category)

    // 숙박지에서 하루를 닫되, 그날 몫을 거의 채웠을 때만 — 동선상 숙박지가 첫 방문지로 오면
    // 1일차가 1곳으로 끝나고 나머지가 다음 날로 몰렸다(1곳 / 5곳).
    if ((lodgingHere && cur.length >= Math.max(2, quota - 1)) || cur.length >= quota) {
      plans.push({ day: dayNo, items: cur, distanceKm: sumKm(cur) })
      cur = []
      startIdx = i + 1
    }
  }
  if (cur.length > 0) {
    plans.push({ day: plans.length + 1, items: cur, distanceKm: sumKm(cur) })
  }
  return plans
}

/**
 * 날짜별 식사 후보 — 그날 방문지에서 가까운 맛집 최대 2곳(5km 이내). 앞 날짜에 쓴 곳은 다시 쓰지 않는다.
 * 저장된 풀에서 그때그때 고르므로 순서를 바꾸거나 장소를 빼도 그날 동선에 맞게 따라온다.
 */
export function mealOptions(course: Course, days: DayPlan[]): Map<number, { place: Place; km: number; near: string }[]> {
  const out = new Map<number, { place: Place; km: number; near: string }[]>()
  const used = new Set<string>()
  for (const d of days) {
    const ranked = (course.mealPool ?? [])
      .filter((p) => !used.has(p.id))
      .map((place) => {
        const stops = d.items.map((it) => ({ name: it.place.name, km: haversineKm(it.place.position, place.position) }))
        const best = stops.reduce((a, b) => (b.km < a.km ? b : a), { name: '', km: Infinity })
        return { place, km: Math.round(best.km * 10) / 10, near: best.name }
      })
      .filter((x) => x.km <= 5)
      .sort((a, b) => a.km - b.km)
      .slice(0, 2)
    for (const x of ranked) used.add(x.place.id)
    if (ranked.length > 0) out.set(d.day, ranked)
  }
  return out
}

function sumKm(items: CourseItem[]): number {
  return Math.round(items.reduce((a, it) => a + it.distanceFromPrevKm, 0) * 10) / 10
}
