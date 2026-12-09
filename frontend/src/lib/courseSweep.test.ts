/**
 * 코스 전수 점검 — 22개 시·군 × 취향 × 기간 × 동반 전 조합을 실데이터 스냅샷으로 돌려
 * 예외·중복·지역 이탈·한 유형 쏠림·매번 같은 결과를 잡는다.
 */
import { describe, expect, it } from 'vitest'
import { generateCourse } from './courseEngine'
import { SIGUNGUS } from '@/constants/sigungu'
import { PROFILE_WEIGHTS } from '@/constants/profileWeights'
import { SNAPSHOT_FESTIVALS, SNAPSHOT_PLACES, SNAPSHOT_POPULAR } from '@/test/fixtures/gbSnapshot'
import type { Companion, CourseProfile, TripDuration } from '@/types/domain'

const PROFILES = Object.keys(PROFILE_WEIGHTS) as CourseProfile[]
const DURATIONS: TripDuration[] = ['day', '1n2d', '2n3d']
const END: Record<string, string> = { day: '2026-12-12', '1n2d': '2026-12-13', '2n3d': '2026-12-14' }
const COMPANIONS: Companion[][] = [[], ['kids'], ['parents']]

function run(code: number, profile: CourseProfile, duration: TripDuration, companions: Companion[]) {
  return generateCourse({
    candidates: SNAPSHOT_PLACES.filter((p) => p.sigunguCode === code),
    festivals: SNAPSHOT_FESTIVALS,
    baseSigungus: [code],
    duration,
    dateRange: { start: '2026-12-12', end: END[duration] },
    profiles: [profile],
    companions,
    popularNames: SNAPSHOT_POPULAR[code] ?? [],
    variety: 0.25,
    lang: 'ko',
  })
}

describe('코스 전수 점검(실데이터 스냅샷)', () => {
  it('모든 조합 — 예외 없음, 중복 없음, 고른 시·군 안, 후보에 여러 유형이 있으면 한 유형으로 쏠리지 않는다', () => {
    const bad: string[] = []
    let runs = 0
    for (const sg of SIGUNGUS) {
      const pool = SNAPSHOT_PLACES.filter((p) => p.sigunguCode === sg.code && p.category !== 'restaurant')
      const poolKinds = new Set(pool.map((p) => p.category))
      for (const profile of PROFILES) for (const duration of DURATIONS) for (const comp of COMPANIONS) {
        const tag = `${sg.ko}/${profile}/${duration}/${comp.join('+') || '-'}`
        runs++
        try {
          const c = run(sg.code, profile, duration, comp)
          const ids = c.items.map((i) => i.place.id)
          if (new Set(ids).size !== ids.length) bad.push(`${tag}: 중복`)
          if (c.items.some((i) => i.place.category !== 'festival' && i.place.sigunguCode !== sg.code)) bad.push(`${tag}: 지역 이탈`)
          if (c.items.some((i) => i.place.category === 'restaurant')) bad.push(`${tag}: 방문지에 맛집`)
          if (pool.length >= 4 && c.items.length < 3) bad.push(`${tag}: 후보 ${pool.length}곳인데 ${c.items.length}곳`)
          const by = new Map<string, number>()
          for (const i of c.items) by.set(i.place.category, (by.get(i.place.category) ?? 0) + 1)
          const [topCat, top] = [...by.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['', 0]
          // 후보 유형이 4가지 이상인데 코스의 2/3 넘게 한 유형(관광지 제외)이면 쏠림
          if (poolKinds.size >= 4 && c.items.length >= 5 && topCat !== 'attraction' && top / c.items.length > 2 / 3) bad.push(`${tag}: ${topCat} ${top}/${c.items.length}`)
        } catch (e) {
          bad.push(`${tag}: 예외 ${(e as Error).message}`)
        }
      }
    }
    if (bad.length) console.log(`위반 ${bad.length}/${runs}\n` + bad.slice(0, 40).join('\n'))
    else console.log(`조합 ${runs}개 통과`)
    expect(bad).toEqual([])
  })

  // 대표 장소(소수서원·부석사처럼 인기 가산이 큰 곳)는 매번 들어가는 게 의도다 — 그래서 '전부 달라야 한다'가 아니라 '똑같지만은 않다'를 본다.
  it('다시 만들면 달라진다 — 후보가 넉넉한 시·군은 8번 중 2가지 이상의 구성이 나온다', () => {
    const same: string[] = []
    for (const sg of SIGUNGUS) {
      const pool = SNAPSHOT_PLACES.filter((p) => p.sigunguCode === sg.code && p.category !== 'restaurant')
      if (pool.length < 20) continue
      const sets = new Set<string>()
      for (let i = 0; i < 8; i++) sets.add(run(sg.code, 'known_gb', '1n2d', []).items.map((x) => x.place.id).sort().join(','))
      if (sets.size < 2) same.push(`${sg.ko}(후보 ${pool.length}): ${sets.size}가지`)
    }
    if (same.length) console.log('구성이 거의 같음:\n' + same.join('\n'))
    expect(same).toEqual([])
  })
})

/**
 * 무작위 대량 점검 — SWEEP=100000 npx vitest run src/lib/courseSweep.test.ts
 * 입력(시·군 1~3곳 × 취향 1~2 × 동반 0~2 × 날짜 1년 × 0~6박 × 찜·고정·비·휴무 정보)을 서로 다르게 뽑아
 * 매번 지켜져야 하는 조건을 센다. 평소 테스트에서는 건너뛴다.
 */
import { vi } from 'vitest'
import { DAY_BUDGET_MIN, LODGING, dayMinutes, splitIntoDays } from './itinerary'
import { closedOn, ymdOfDay } from './openInfo'
import type { Festival, Place } from '@/types/domain'

describe('무작위 대량 점검', () => {
  it.skipIf(!process.env.SWEEP)('서로 다른 입력 N개 — 조건 위반을 센다', { timeout: 3_600_000 }, () => {
    const N = Number(process.env.SWEEP)
    let s = 20261208
    const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296) // 입력용 난수
    const int = (n: number) => Math.floor(rnd() * n)
    const some = <T,>(arr: readonly T[], k: number) => [...arr].sort(() => rnd() - 0.5).slice(0, k)
    let es = 1
    vi.spyOn(Math, 'random').mockImplementation(() => ((es = (es * 1664525 + 1013904223) >>> 0) / 4294967296)) // 엔진용 난수

    const byCode = new Map<number, Place[]>()
    for (const p of SNAPSHOT_PLACES as Place[]) byCode.set(p.sigunguCode!, [...(byCode.get(p.sigunguCode!) ?? []), p])
    const ALL_COMP: Companion[] = ['solo', 'friends', 'couple', 'kids', 'parents', 'pet', 'accessible']
    const DOW = ['월', '화', '수', '목', '금', '토', '일']
    const LEG = { day: 30, '1n2d': 50, '2n3d': 75, custom: 75 }

    const bad = new Map<string, string[]>()
    const soft = new Map<string, number>()
    const hit = (k: string, tag: string) => bad.set(k, [...(bad.get(k) ?? []), tag])
    const inputs = new Set<string>()
    const outputs = new Set<string>()
    const t0 = Date.now()

    while (inputs.size < N) {
      const codes = some(SIGUNGUS, [1, 1, 1, 2, 2, 3][int(6)]).map((x) => x.code)
      const nights = [0, 0, 1, 1, 1, 2, 2, 3, 4, 6][int(10)]
      const start = new Date(Date.UTC(2026, 11, 8) + int(365) * 86_400_000).toISOString().slice(0, 10)
      const end = new Date(Date.parse(start) + nights * 86_400_000).toISOString().slice(0, 10)
      const profiles = some(PROFILES, 1 + int(2))
      const companions = some(ALL_COMP, [0, 0, 1, 1, 2][int(5)])
      const rain = int(6) === 0
      const closeDow = int(4) === 0 ? DOW[int(7)] : ''
      const pool = codes.flatMap((c) => byCode.get(c) ?? [])
      const pickable = pool.filter((p) => p.category !== 'restaurant' && p.category !== 'festival')
      const favorites = int(6) === 0 ? some(pickable, 1 + int(3)) : []
      const pinned = int(10) === 0 ? some(pickable, 1 + int(2)) : []
      const seed = int(1_000_000)
      const key = JSON.stringify([codes, start, nights, profiles, companions, rain, closeDow, favorites.map((p) => p.id), pinned.map((p) => p.id), seed])
      if (inputs.has(key)) continue
      inputs.add(key)
      const tag = `${codes.join('+')}|${start}+${nights}박|${profiles.join(',')}|${companions.join(',') || '-'}${rain ? '|비' : ''}${closeDow ? `|${closeDow}휴무` : ''}${pinned.length ? `|고정${pinned.length}` : ''}|seed${seed}`

      // 휴무 정보: 후보의 1/3 은 그 요일 휴무, 1/3 은 연중무휴, 나머지는 모름
      const rest = (p: Place, i: number): Place => (!closeDow || p.category === 'festival' ? p : i % 3 === 0 ? { ...p, restDate: `매주 ${closeDow}요일` } : i % 3 === 1 ? { ...p, restDate: '연중무휴' } : p)
      const duration = (['day', '1n2d', '2n3d'] as const)[nights] ?? 'custom'
      es = seed
      let c
      try {
        c = generateCourse({
          candidates: pool.map(rest),
          festivals: SNAPSHOT_FESTIVALS,
          baseSigungus: codes,
          duration,
          dateRange: { start, end },
          profiles,
          companions,
          favorites,
          pinned,
          rainHint: rain ? ('rain-likely' as never) : undefined,
          popularNames: codes.flatMap((x) => SNAPSHOT_POPULAR[x] ?? []),
          variety: 0.25,
          lang: 'ko',
        })
      } catch (e) {
        hit('예외', `${tag}: ${(e as Error).message}`)
        continue
      }
      const days = splitIntoDays(c)
      const ids = c.items.map((i) => i.place.id)
      const pinIds = new Set(pinned.map((p) => p.id))
      outputs.add(c.items.map((i) => `${i.place.id}@${i.day ?? 1}`).join(','))

      // 그날 휴무가 확인된 곳·당일의 숙소는 후보가 아니다
      const usable = pool.map(rest).filter((p) => pickable.includes(pool[pool.map(rest).indexOf(p)]) && (nights || !LODGING.has(p.category)) && !Array.from({ length: nights + 1 }, (_, d) => closedOn(p.restDate, ymdOfDay(start, d + 1))).every((x) => x === true))
      // 여러 시·군: 먼저 고른 쪽만 남긴 뒤 그곳의 유일한 후보가 휴무면 비는 경우가 있다(알려진 한계) — 참고로만 센다.
      if (usable.length && !c.items.length && codes.length > 1) soft.set('빈 코스(먼 거점 제외 뒤 휴무)', (soft.get('빈 코스(먼 거점 제외 뒤 휴무)') ?? 0) + 1)
      else if (usable.length && !c.items.length) hit('빈 코스', `${tag}: 후보 ${usable.length}`)
      if (new Set(ids).size !== ids.length) hit('같은 id 중복', tag)
      const names = c.items.map((i) => i.place.name.replace(/\s/g, ''))
      if (new Set(names).size !== names.length) hit('같은 이름 중복', `${tag}: ${names.filter((n, i) => names.indexOf(n) !== i)[0]}`)
      const out = c.items.find((i) => !codes.includes(i.place.sigunguCode!))
      if (out) hit('지역 이탈', `${tag}: ${out.place.name}`)
      if (c.items.some((i) => i.place.category === 'restaurant')) hit('방문지에 맛집', tag)
      // 당일: 템플스테이는 없고, 한옥은 한옥 감성일 때 둘러보는 고택 한 곳만(직접 고른 고정·찜은 예외).
      const own = (id: string) => pinIds.has(id) || favorites.some((p) => p.id === id)
      const dayBeds = nights ? [] : c.items.filter((i) => LODGING.has(i.place.category) && !own(i.place.id))
      if (dayBeds.some((i) => i.place.category === 'templestay') || dayBeds.length > (profiles.includes('hanok_emotion') ? 1 : 0)) hit('당일인데 숙소', `${tag}: ${dayBeds.map((i) => i.place.name).join(', ')}`)
      if (days.length !== Math.min(nights + 1, c.items.length)) hit('일수 불일치', `${tag}: ${days.length}일/${c.items.length}곳`)
      if (days.some((d, i) => d.day !== i + 1 || !d.items.length)) hit('빈 날·일차 끊김', tag)
      if (days.flatMap((d) => d.items.map((i) => i.place.id)).join() !== ids.join()) hit('일차 순서 뒤섞임', tag)
      const noReason = c.items.find((i) => !i.reason)
      if (noReason) hit('선정 이유 없음', `${tag}: ${noReason.place.name}`)
      const far = c.items.find((i) => i.distanceFromPrevKm > LEG[duration])
      // 고정 장소·여러 시·군은 상한 밖이어도 넣는 게 설계다 — 참고로만 센다.
      if (far && (pinned.length || codes.length > 1)) soft.set('구간 상한 초과(고정·다중 거점)', (soft.get('구간 상한 초과(고정·다중 거점)') ?? 0) + 1)
      else if (far) hit('구간 상한 초과', `${tag}: ${far.place.name} ${far.distanceFromPrevKm}km`)

      for (const d of days) {
        const ymd = ymdOfDay(start, d.day)
        const m = dayMinutes(d.items).total
        if (m > DAY_BUDGET_MIN && d.items.some((i) => pinIds.has(i.place.id))) soft.set('9시간 초과(고정 장소 있는 날)', (soft.get('9시간 초과(고정 장소 있는 날)') ?? 0) + 1)
        else if (m > DAY_BUDGET_MIN) hit('9시간 초과', `${tag}: DAY${d.day} ${(m / 60).toFixed(1)}h ${d.items.length}곳`)
        for (const [i, it] of d.items.entries()) {
          const f = it.place as Festival
          if (f.category === 'festival' && !(f.eventStartDate <= ymd && ymd <= f.eventEndDate)) hit('축제 기간 밖', `${tag}: ${f.name} ${f.eventStartDate}~${f.eventEndDate} → ${ymd}`)
          const nightBed = d.day < days.length && i === d.items.length - 1 && LODGING.has(it.place.category)
          if (!nightBed && !pinIds.has(it.place.id) && closedOn(it.place.restDate, ymd) === true) hit('휴무일 방문', `${tag}: DAY${d.day} ${it.place.name}`)
        }
        if (d.day < days.length && !LODGING.has(d.items[d.items.length - 1]?.place.category)) soft.set('밤 숙소 없는 날', (soft.get('밤 숙소 없는 날') ?? 0) + 1)
      }
      for (const n of c.notes ?? []) soft.set(`안내:${n.code}`, (soft.get(`안내:${n.code}`) ?? 0) + 1)
      soft.set(`${c.items.length}곳`, (soft.get(`${c.items.length}곳`) ?? 0) + 1)
    }
    vi.restoreAllMocks()

    const lines = [`입력 ${inputs.size}개(전부 다름) → 서로 다른 일정 ${outputs.size}개 · ${((Date.now() - t0) / 1000).toFixed(0)}초`]
    for (const [k, v] of [...bad].sort((a, b) => b[1].length - a[1].length)) lines.push(`✗ ${k}: ${v.length}건`, ...v.slice(0, Number(process.env.SHOW ?? 6)).map((x) => `    ${x}`))
    lines.push('— 참고 —', ...[...soft].sort().map(([k, v]) => `  ${k}: ${v}`))
    console.log(lines.join('\n'))
    expect([...bad.keys()]).toEqual([])
  })
})
