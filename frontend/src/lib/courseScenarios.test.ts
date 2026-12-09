/**
 * 코스 시나리오 — 홈 입력(지역·날짜·취향·동반)이 실제 일정으로 어떻게 나오는지 실데이터 스냅샷으로 검증.
 * DUMP=1 로 돌리면 시나리오별 일정표를 출력한다(수정 전후 비교용).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { avoidClosedDays, generateCourse, planDays } from './courseEngine'
import { CATEGORY_STAY_MINUTES, DAY_BUDGET_MIN, LODGING, mealOptions, splitIntoDays, type DayPlan } from './itinerary'
import { closedOn } from './openInfo'
import { estimateMinutes } from './geo'
import { SNAPSHOT_FESTIVALS, SNAPSHOT_PLACES, SNAPSHOT_POPULAR } from '@/test/fixtures/gbSnapshot'
import type { Companion, Course, CourseProfile, Festival, Place, TripDuration } from '@/types/domain'

interface Scenario {
  label: string
  sigungus: number[]
  start: string
  end: string
  profiles: CourseProfile[]
  companions?: Companion[]
}

const nights = (s: Scenario) => Math.round((Date.parse(s.end) - Date.parse(s.start)) / 86_400_000)
const durationOf = (s: Scenario): TripDuration => (['day', '1n2d', '2n3d'] as const)[nights(s)] ?? 'custom'

/** Home.generateFromInput 과 같은 방식 — 후보는 고른 시·군에서만 받는다. */
function run(s: Scenario, patch: (p: Place) => Place = (p) => p): Course {
  return generateCourse({
    candidates: (SNAPSHOT_PLACES as Place[]).filter((p) => s.sigungus.includes(p.sigunguCode!)).map(patch),
    festivals: SNAPSHOT_FESTIVALS,
    baseSigungus: s.sigungus,
    duration: durationOf(s),
    dateRange: { start: s.start, end: s.end },
    profiles: s.profiles,
    companions: s.companions,
    popularNames: s.sigungus.flatMap((c) => SNAPSHOT_POPULAR[c] ?? []),
    variety: 0.25,
    lang: 'ko',
  })
}

const SCENARIOS = {
  // 지역 미선택 + 1박 → Home 이 자동 거점을 안동 한 곳으로 잡는다(2박 이상일 때만 안동·경주).
  default: { label: '기본값(지역 미선택·오늘~내일)', sigungus: [11], start: '2026-12-04', end: '2026-12-05', profiles: ['known_gb'] },
  andong: { label: '안동 1박2일 한옥 감성', sigungus: [11], start: '2026-12-12', end: '2026-12-13', profiles: ['hanok_emotion'] },
  gyeongjuKids: { label: '경주 당일 아이 동반', sigungus: [2], start: '2026-12-12', end: '2026-12-12', profiles: ['known_gb'], companions: ['kids'] },
  bonghwaIn: { label: '봉화 축제 기간 안(12/19~20)', sigungus: [8], start: '2026-12-19', end: '2026-12-20', profiles: ['festival_link'] },
  bonghwaOut: { label: '봉화 축제 기간 밖(12/12~13)', sigungus: [8], start: '2026-12-12', end: '2026-12-13', profiles: ['festival_link'] },
  bonghwaEdge: { label: '봉화 2박3일, 축제가 둘째 날 시작(12/18~20)', sigungus: [8], start: '2026-12-18', end: '2026-12-20', profiles: ['festival_link'] },
  bonghwaLastDay: { label: '봉화 2박3일, 축제가 첫날 끝남(송이축제 ~10/18, 10/18~20)', sigungus: [8], start: '2026-10-18', end: '2026-10-20', profiles: ['festival_link'] },
  week: { label: '안동 6박7일', sigungus: [11], start: '2026-12-12', end: '2026-12-18', profiles: ['known_gb'] },
  multi: { label: '안동+경주 2박3일', sigungus: [11, 2], start: '2026-12-12', end: '2026-12-14', profiles: ['known_gb'] },
  scarce: { label: '후보 부족 — 칠곡 2박3일(후보 5곳)', sigungus: [22], start: '2026-12-12', end: '2026-12-14', profiles: ['known_gb'] },
} satisfies Record<string, Scenario>
const ALL: Scenario[] = Object.values(SCENARIOS)

/** 그날 이동 + 체류 시간(분) — 결과 화면의 일차 머리줄과 같은 계산. */
const dayMinutes = (d: DayPlan) =>
  d.items.reduce((a, it) => a + CATEGORY_STAY_MINUTES[it.place.category] + estimateMinutes(it.distanceFromPrevKm), 0)
/** n일차의 날짜(YYYYMMDD) */
const dateOfDay = (s: Scenario, day: number) =>
  new Date(Date.parse(s.start) + (day - 1) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')

function dump(s: Scenario, c: Course): string {
  const lines = [`\n■ ${s.label} → "${c.title}" ${c.items.length}곳 · ${c.totalDistanceKm}km · 이동 ${c.estimatedTravelMinutes}분`]
  for (const d of splitIntoDays(c)) {
    lines.push(`  DAY ${d.day} (${dateOfDay(s, d.day)}) — ${d.items.length}곳 · ${d.distanceKm}km · ${(dayMinutes(d) / 60).toFixed(1)}시간`)
    for (const it of d.items) lines.push(`     ${it.order}. [${it.place.category}] ${it.place.name} (+${it.distanceFromPrevKm}km)${it.reason ? ` ← ${it.reason}` : ''}`)
  }
  for (const n of c.notes ?? []) lines.push(`  ※ ${JSON.stringify(n)}`)
  return lines.join('\n')
}

/** 변동(variety)을 고정 — 같은 입력·같은 seed 면 같은 일정이 나와야 수정 전후를 비교할 수 있다. */
function seedRandom(seed: number) {
  vi.spyOn(Math, 'random').mockImplementation(() => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  })
}
const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1)
/** 시나리오를 seed 20개로 돌려 매번 성립해야 하는 조건을 확인한다. */
function everySeed(s: Scenario, check: (c: Course, days: DayPlan[]) => void) {
  for (const seed of SEEDS) {
    seedRandom(seed)
    const c = run(s)
    check(c, splitIntoDays(c))
  }
}

describe('코스 시나리오(실데이터 스냅샷)', () => {
  afterEach(() => vi.restoreAllMocks())

  it('일정표 출력(DUMP=1)', () => {
    const out = ALL.map((s) => {
      seedRandom(42)
      return dump(s, run(s))
    }).join('\n')
    if (process.env.DUMP) console.log(out)
    expect(out).toContain('DAY')
  })

  it('지역 — 고른 시·군 밖의 장소는 들어가지 않는다', () => {
    for (const s of ALL) {
      everySeed(s, (c) => {
        for (const it of c.items) expect(s.sigungus, `${s.label}: ${it.place.name}`).toContain(it.place.sigunguCode)
      })
    }
  })

  it('날짜 — 일수는 박수+1, 일차는 1부터 끊김 없이 이어지고 같은 장소가 두 번 나오지 않는다', () => {
    for (const s of ALL) {
      everySeed(s, (c, days) => {
        expect(days.length, s.label).toBe(Math.min(nights(s) + 1, c.items.length))
        expect(days.map((d) => d.day)).toEqual(days.map((_, i) => i + 1))
        expect(days.flatMap((d) => d.items).map((it) => it.place.id)).toEqual(c.items.map((it) => it.place.id))
        expect(new Set(c.items.map((it) => it.place.id)).size).toBe(c.items.length)
      })
    }
  })

  it('숙소 — 1박 이상이면 첫날은 숙소에서 끝나고, 여행 마지막 방문지는 숙소가 아니다', () => {
    for (const s of [SCENARIOS.default, SCENARIOS.andong, SCENARIOS.bonghwaIn, SCENARIOS.bonghwaOut, SCENARIOS.bonghwaEdge]) {
      everySeed(s, (_c, days) => {
        const lastOf = (d: DayPlan) => d.items[d.items.length - 1].place
        expect(LODGING.has(lastOf(days[0]).category), `${s.label}: DAY 1 끝 = ${lastOf(days[0]).name}`).toBe(true)
        expect(LODGING.has(lastOf(days[days.length - 1]).category), `${s.label}: 마지막 방문지`).toBe(false)
      })
    }
  })

  it('2박 이상 — 마지막 날을 뺀 모든 날이 숙소에서 끝난다', () => {
    for (const s of [SCENARIOS.bonghwaEdge, SCENARIOS.bonghwaLastDay, SCENARIOS.week]) {
      everySeed(s, (_c, days) => {
        for (const d of days.slice(0, -1)) {
          const last = d.items[d.items.length - 1].place
          expect(LODGING.has(last.category), `${s.label}: DAY ${d.day} 끝 = ${last.name}`).toBe(true)
        }
      })
    }
  })

  it('맛집 — 방문지로 뽑지 않고, 그날 동선 5km 안의 식사 후보로만 붙는다', () => {
    for (const s of ALL) {
      everySeed(s, (c) => expect(c.items.map((it) => it.place.category), s.label).not.toContain('restaurant'))
    }
    everySeed(SCENARIOS.gyeongjuKids, (c, days) => {
      const meals = mealOptions(c, days)
      expect(meals.get(1)?.length, '경주 당일 식사 후보').toBeGreaterThan(0)
      for (const m of meals.get(1)!) {
        expect(m.place.category).toBe('restaurant')
        expect(m.km).toBeLessThanOrEqual(5)
      }
    })
  })

  it('당일 — 숙소를 넣지 않는다', () => {
    everySeed(SCENARIOS.gyeongjuKids, (c) => {
      expect(c.items.some((it) => LODGING.has(it.place.category))).toBe(false)
      expect(c.items).toHaveLength(4)
    })
  })

  it('동반(아이) — 아이에게 감점인 서원·템플스테이는 자리를 보장받지 않고, 체험이 들어간다', () => {
    everySeed(SCENARIOS.gyeongjuKids, (c) => {
      const cats = c.items.map((it) => it.place.category)
      expect(cats).not.toContain('seowon')
      expect(cats).not.toContain('templestay')
      expect(cats).toContain('experience')
    })
  })

  it('취향(한옥 감성) — 한옥 숙소와 서원 2곳 이상이 들어간다', () => {
    everySeed(SCENARIOS.andong, (c) => {
      const cats = c.items.map((it) => it.place.category)
      expect(cats).toContain('hanok')
      expect(cats.filter((x) => x === 'seowon').length).toBeGreaterThanOrEqual(2)
    })
  })

  it('축제 기간 안 — 축제가 들어가고, 배정된 날짜에 실제로 열린다', () => {
    for (const s of [SCENARIOS.bonghwaIn, SCENARIOS.bonghwaEdge, SCENARIOS.bonghwaLastDay]) {
      everySeed(s, (_c, days) => {
        const hit = days
          .flatMap((d) => d.items.map((it) => ({ d, f: it.place as Festival })))
          .filter((x) => x.f.category === 'festival')
        expect(hit, s.label).toHaveLength(1)
        const ymd = dateOfDay(s, hit[0].d.day)
        expect(
          hit[0].f.eventStartDate <= ymd && ymd <= hit[0].f.eventEndDate,
          `${s.label}: ${hit[0].f.name} ${hit[0].f.eventStartDate}~${hit[0].f.eventEndDate} 를 ${ymd} 에 배정`,
        ).toBe(true)
      })
    }
  })

  it('축제 기간 밖 — 축제를 넣지 않는다', () => {
    everySeed(SCENARIOS.bonghwaOut, (c) => {
      expect(c.items.some((it) => it.place.category === 'festival')).toBe(false)
    })
  })

  it('하루 일정량 — 이동+체류가 하루 9시간을 넘지 않고, 한 구간은 기간별 상한(1박 이하 50km·2박 75km) 안이다', () => {
    for (const s of ALL) {
      everySeed(s, (c, days) => {
        for (const d of days) expect(dayMinutes(d), `${s.label} DAY ${d.day}`).toBeLessThanOrEqual(DAY_BUDGET_MIN)
        const limit = (nights(s) >= 2 ? 75 : 50) * (s.sigungus.length > 1 ? 2 : 1)
        for (const it of c.items) expect(it.distanceFromPrevKm, `${s.label}: ${it.place.name}`).toBeLessThanOrEqual(limit)
      })
    }
  })

  it('후보 부족 — 있는 만큼만 담고(5곳), 빈 날을 만들지 않는다', () => {
    everySeed(SCENARIOS.scarce, (c, days) => {
      expect(c.items).toHaveLength(5)
      expect(days).toHaveLength(3)
      for (const d of days) expect(d.items.length).toBeGreaterThan(0)
    })
  })
})

describe('확인된 휴무·선정 이유·조정 내역', () => {
  afterEach(() => vi.restoreAllMocks())
  // 2026-12-12 는 토요일, 12-13 은 일요일.
  const closedSat = (p: Place): Place => (p.category === 'festival' ? p : { ...p, restDate: '매주 토요일' })

  it('closedOn — 요일이 분명할 때만 판정하고, 모르면 undefined', () => {
    expect(closedOn('매주 월요일', '20261214')).toBe(true)
    expect(closedOn('매주 월요일', '20261212')).toBe(false)
    expect(closedOn('연중무휴', '20261214')).toBe(false)
    expect(closedOn('둘째·넷째 주 월요일', '20261214')).toBeUndefined()
    expect(closedOn('3월, 11월 2번째 월요일 (단, 정원은 정상 운영)', '20261214')).toBeUndefined()
    expect(closedOn('매주 주말', '20261213')).toBe(true)
    expect(closedOn(undefined, '20261214')).toBeUndefined()
    expect(closedOn('설날·추석 당일', '20261214')).toBeUndefined()
  })

  it('당일 — 그날 휴무가 확인된 곳은 넣지 않는다', () => {
    // 불국사·석굴암만 토요일 휴무로 표시 → 토요일 당일 코스에 둘 다 없어야 한다.
    const patch = (p: Place): Place => (/불국사|석굴암/.test(p.name) ? { ...p, restDate: '매주 토요일' } : p)
    everySeed(SCENARIOS.gyeongjuKids, () => undefined)
    for (const seed of SEEDS) {
      seedRandom(seed)
      const c = run(SCENARIOS.gyeongjuKids, patch)
      expect(c.items.length).toBeGreaterThan(0)
      for (const it of c.items) expect(closedOn(it.place.restDate, '20261212'), it.place.name).not.toBe(true)
      expect(c.notes?.some((n) => n.code === 'closedSkipped')).toBe(true)
    }
  })

  it('1박 이상 — 휴무일에 놓일 방문지는 문 여는 날로 옮긴다(밤 숙소 제외)', () => {
    for (const seed of SEEDS) {
      seedRandom(seed)
      const c = run(SCENARIOS.andong, closedSat)
      const days = splitIntoDays(c)
      for (const d of days) {
        for (const [i, it] of d.items.entries()) {
          const nightBed = d.day < days.length && i === d.items.length - 1 && LODGING.has(it.place.category)
          if (!nightBed) expect(closedOn(it.place.restDate, dateOfDay(SCENARIOS.andong, d.day)), `DAY ${d.day} ${it.place.name}`).not.toBe(true)
        }
      }
    }
  })

  it('avoidClosedDays — 운영 정보를 나중에 불러와도 휴무일과 겹친 곳을 다른 날로 옮긴다', () => {
    seedRandom(1)
    const c = run(SCENARIOS.andong)
    const first = c.items[0]
    const withInfo = { ...c, items: c.items.map((it) => (it === first ? { ...it, place: { ...it.place, restDate: '매주 토요일' } } : it)) }
    const fixed = avoidClosedDays(withInfo)
    expect(fixed.moved).toBe(1)
    expect(splitIntoDays(fixed.course)[1].items.map((it) => it.place.id)).toContain(first.place.id)
    expect(fixed.course.items).toHaveLength(c.items.length)
  })

  it('모든 방문지에 뽑힌 이유가 붙고, 반영한 선호가 코스에 남는다', () => {
    for (const s of ALL) {
      everySeed(s, (c) => {
        for (const it of c.items) expect(it.reason, `${s.label}: ${it.place.name}`).toBeTruthy()
        expect(c.basis?.profiles).toEqual(s.profiles)
      })
    }
    everySeed(SCENARIOS.bonghwaIn, (c) => expect(c.items.find((it) => it.place.category === 'festival')?.reason).toBe('festival'))
  })

  it('조정 내역 — 후보 부족은 알맞은 일수를, 축제 없음은 그 사실을 남긴다', () => {
    everySeed(SCENARIOS.scarce, (c) => expect(c.notes).toContainEqual({ code: 'fewPlaces', n: 5, target: 8, days: 2 }))
    everySeed(SCENARIOS.bonghwaOut, (c) => expect(c.notes?.map((n) => n.code)).toContain('noFestival'))
    everySeed(SCENARIOS.bonghwaIn, (c) => expect(c.notes?.map((n) => n.code) ?? []).not.toContain('noFestival'))
    everySeed(SCENARIOS.andong, (c) => expect(c.notes).toBeUndefined())
  })
})

describe('planDays', () => {
  const at = (id: string, category: Place['category'], lat: number, extra: object = {}): Place =>
    ({ id, contentTypeId: 12, category, name: id, address: '', position: { lat, lng: 128 }, ...extra }) as Place

  it('축제가 열리지 않는 날에 놓이면 열리는 날로 옮기고, 첫날은 숙소로 끝낸다', () => {
    // 동선상 축제(f)는 첫날 자리지만 둘째 날(12/13)에만 열린다.
    const f = at('f', 'festival', 36.01, { eventStartDate: '20261213', eventEndDate: '20261213' })
    const route = [f, at('a', 'attraction', 36.02), at('h', 'hanok', 36.03), at('b', 'attraction', 36.04), at('c', 'attraction', 36.05), at('d', 'attraction', 36.06)]
    const plan = planDays(route, { lat: 36, lng: 128 }, 2, { start: '2026-12-12', end: '2026-12-13' })!
    expect(plan.find((x) => x.place.id === 'f')!.day).toBe(2)
    const day1 = plan.filter((x) => x.day === 1)
    expect(day1[day1.length - 1].place.id).toBe('h')
  })

  it('개수로 자르면 다음 날 되돌아가야 하는 곳은 가까운 날로 옮긴다', () => {
    // 개수로 자르면 셋째 날이 d → c 인데, d 는 둘째 날 이동 경로(h1 → b1) 위에 있고 c 는 둘째 날 숙소(h2) 바로 옆이다.
    // d 를 둘째 날 가는 길에 들르면 셋째 날 40km 를 내려갔다 되돌아오지 않아도 된다.
    const route = [at('a1', 'attraction', 36.0), at('a2', 'attraction', 36.01), at('h1', 'hanok', 36.02), at('b1', 'attraction', 36.9), at('b2', 'attraction', 36.91), at('h2', 'hanok', 36.92), at('d', 'attraction', 36.55), at('c', 'attraction', 36.93)]
    const plan = planDays(route, { lat: 36, lng: 128 }, 3)!
    expect(plan.find((x) => x.place.id === 'd')!.day).toBe(2)
    expect(plan.filter((x) => x.day === 2).pop()!.place.id).toBe('h2')
    expect(plan.filter((x) => x.day === 3).map((x) => x.place.id)).toEqual(['c'])
  })

  it('당일은 일차를 배정하지 않는다', () => {
    expect(planDays([at('a', 'attraction', 36.01), at('b', 'attraction', 36.02)], { lat: 36, lng: 128 }, 1)).toBeUndefined()
  })
})
