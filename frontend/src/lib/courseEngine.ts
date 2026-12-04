// 이 모듈은 서버(api/course.ts)에서도 번들돼 실행된다 — 서버 번들러는 경로 별칭을 모르므로 상대 경로 + .js 확장자로,
// 그리고 브라우저 전용 모듈(axios·IndexedDB·React)을 끌고 오지 않는 순수 모듈만 import 한다.
import { PROFILE_WEIGHTS, type ProfileWeights } from '../constants/profileWeights.js'
import { findSigungu } from '../constants/sigungu.js'
import { visitorBoostFor } from './visitorIndex.js'
import { isoToYmd } from './ymd.js'
import { estimateMinutes, haversineKm } from './geo.js'
import { LODGING, daysOf } from './itinerary.js'
import type { RainHint } from './rainHint.js'
import type {
  CategoryId,
  CollabContributor,
  Companion,
  Course,
  CourseItem,
  CourseProfile,
  DateRange,
  Festival,
  LatLng,
  Place,
  TripDuration,
} from '../types/domain.js'
import type { Lang } from '../types/domain.js'

export interface GenerateOptions {
  candidates: Place[]
  festivals: Festival[]
  baseSigungus: number[]
  /** 사용자 거점 좌표 (없으면 후보들 중 sigungu 중심 fallback) */
  baseCenter?: LatLng
  duration: TripDuration
  dateRange?: DateRange
  /** 단일 또는 다중 코스 유형. profiles 가 있으면 우선. */
  profile?: CourseProfile
  profiles?: CourseProfile[]
  /** 호환용 — 명시되면 사용, 아니면 profiles 에 'hidden_gb' 포함 여부로 자동 결정. */
  hiddenMode?: boolean
  /** 찜한 장소들 — 가중치 부여 (FR-17) */
  favorites?: Place[]
  /**
   * 반드시 코스에 넣을 장소들 — 운영자가 테마 코스에 지정한 곳.
   * 점수·카테고리 quota 와 무관하게 먼저 자리를 잡고, 나머지 자리를 평소대로 채운다.
   * (목표 개수를 넘기면 앞에서부터만 쓴다. 좌표 없는 장소는 경로 계산이 깨지므로 버린다.)
   */
  pinned?: Place[]
  /** 날씨 힌트 — 'rain-likely' 면 실내(experience/hanok/market/temple) 가중치↑, 야외(trail)↓ */
  rainHint?: RainHint
  /** 동반자 — 카테고리 가중치 조정 (친구·연인·아이·부모님·반려동물·무장애) */
  companions?: Companion[]
  /**
   * 관광 빅데이터(연관 관광지)가 주목한 장소명 — 순위순. 이름이 맞는 후보에 가산한다.
   * 이 신호가 없으면 같은 카테고리 후보의 점수가 전부 같아져, 입력 순서(제목 가나다순)대로
   * 'ㄱ'으로 시작하는 곳만 뽑힌다(안동 코스에 하회마을·도산서원이 한 번도 안 나오던 원인).
   */
  popularNames?: string[]
  /** 동점 후보 사이의 무작위 폭(0~1). 0(기본)이면 결정적 — 같은 조건이면 늘 같은 코스. */
  variety?: number
  lang: Lang
  title?: string
}

/** 이름 비교용 — 공백과 "[유네스코 세계유산]"·"(안동)" 같은 꼬리표를 뗀다. */
function nameKey(s: string): string {
  return s.replace(/\[[^\]]*\]|\([^)]*\)/g, '').replace(/\s+/g, '').toLowerCase()
}

/**
 * 장소 인지도 가산 — 유네스코 세계유산 표기, 빅데이터 연관 관광지 순위, 대표 사진 유무.
 * 전부 응답에 실려 온 값이라 추정치가 아니다. 반환값은 곱수(1 = 가산 없음).
 */
function fameMult(p: Place, popularKeys: string[]): number {
  let m = 1
  if (p.name.includes('유네스코')) m *= 1.5
  const key = nameKey(p.name)
  if (key.length >= 2 && popularKeys.length > 0) {
    // 짧은 쪽이 3자 미만이면 부분일치가 우연히 맞는다("경주" 등) — 완전일치만 인정.
    const idx = popularKeys.findIndex((k) => k === key || (Math.min(k.length, key.length) >= 3 && (k.includes(key) || key.includes(k))))
    if (idx >= 0) m *= 1.8 - 0.8 * (idx / popularKeys.length)
  }
  if (p.thumbnail) m *= 1.1
  return m
}

/**
 * 동반자별 카테고리 multiplier — scoreOf 에서 곱한다. 여러 동반자가 겹치면
 * mergeCompanionMult 로 병합해 과증폭을 막는다. 'accessible' 은 카테고리가 아니라
 * 장소의 무장애 정보로 별도 가산하므로 비워 둔다.
 */
const COMPANION_MULT: Record<Companion, Partial<Record<CategoryId, number>>> = {
  solo:    { temple: 1.25, trail: 1.2, seowon: 1.15, hanok: 1.1 },
  friends: { experience: 1.35, market: 1.3, festival: 1.25, attraction: 1.15 },
  couple:  { hanok: 1.3, trail: 1.2, attraction: 1.2, seowon: 1.1 },
  kids:    { experience: 1.4, attraction: 1.25, market: 1.15, seowon: 0.7, templestay: 0.7 },
  parents: { hanok: 1.25, market: 1.25, seowon: 1.2, temple: 1.1, trail: 0.7 },
  pet:     { trail: 1.4, attraction: 1.25, market: 1.05, temple: 0.55, templestay: 0.45 },
  accessible: {},
}

/** 선택된 동반자들의 카테고리 multiplier 를 카테고리별 max 로 병합. 빈 배열이면 빈 객체. */
function mergeCompanionMult(companions: Companion[]): Partial<Record<CategoryId, number>> {
  const merged: Partial<Record<CategoryId, number>> = {}
  for (const c of companions) {
    const m = COMPANION_MULT[c]
    for (const cat of Object.keys(m) as CategoryId[]) {
      const v = m[cat]!
      // 1 미만(감점)은 min, 1 이상(가점)은 max — 한쪽이 깎으면 깎인 값을 존중하되 가점은 가장 큰 값.
      const cur = merged[cat]
      if (cur === undefined) merged[cat] = v
      else if (v < 1 || cur < 1) merged[cat] = Math.min(cur, v)
      else merged[cat] = Math.max(cur, v)
    }
  }
  return merged
}

/** 비 오는 날 카테고리 multiplier — generateCourse 의 scoreOf 에서 추가 가중치로 사용. */
const RAIN_MULT: Record<RainHint, Partial<Record<CategoryId, number>>> = {
  'rain-likely': {
    experience: 1.4, hanok: 1.3, market: 1.3, temple: 1.2, seowon: 1.1,
    trail: 0.5, attraction: 0.85,
  },
  'unstable': {
    experience: 1.15, hanok: 1.1, market: 1.1,
    trail: 0.8,
  },
  'clear': {},
}

const DEFAULT_PROFILE: CourseProfile = 'hanok_emotion'

/**
 * 여행 기간별 코스 파라미터. radiusKm 초과는 선형 감점, hardCutoffKm 초과는 후보 풀에서 제외,
 * legLimitKm 는 한 구간 이동 상한 — 초과 구간을 만드는 아웃라이어를 교체/제거해
 * "잘 가다가 갑자기 100km 점프"를 구조적으로 막는다.
 */
interface DurationProfile {
  target: number
  radiusKm: number
  hardCutoffKm: number
  legLimitKm: number
  allowLodging: boolean
  /** 거점 시군구 외부 후보의 점수 곱 — 당일치기는 거의 0 */
  offBaseMult: number
}
const DURATION_PROFILE: Record<TripDuration, DurationProfile> = {
  day:    { target: 4, radiusKm: 25, hardCutoffKm: 35,  legLimitKm: 30, allowLodging: false, offBaseMult: 0.15 },
  '1n2d': { target: 6, radiusKm: 50, hardCutoffKm: 70,  legLimitKm: 50, allowLodging: true,  offBaseMult: 0.45 },
  '2n3d': { target: 8, radiusKm: 80, hardCutoffKm: 110, legLimitKm: 75, allowLodging: true,  offBaseMult: 0.65 },
  custom: { target: 6, radiusKm: 50, hardCutoffKm: 70,  legLimitKm: 50, allowLodging: true,  offBaseMult: 0.45 },
}

/**
 * 기간 프로파일 — custom(직접 날짜 선택)은 박수로 환산한다. 3박 이상은 밤당 2곳씩 늘리고
 * 반경·구간 상한도 함께 넓힌다(상한 14곳 / 150km). 그대로 두면 4박5일도 1박2일과 같은 6곳이 나온다.
 */
function durationProfileFor(duration: TripDuration, range?: DateRange): DurationProfile {
  const base = DURATION_PROFILE[duration]
  if (duration !== 'custom' || !range) return base
  const ms = new Date(range.end).getTime() - new Date(range.start).getTime()
  if (!Number.isFinite(ms)) return base
  const nights = Math.max(0, Math.round(ms / 86400000))
  if (nights === 0) return DURATION_PROFILE.day
  if (nights === 1) return DURATION_PROFILE['1n2d']
  if (nights === 2) return DURATION_PROFILE['2n3d']
  const target = Math.min(14, 4 + nights * 2)
  const radiusKm = Math.min(150, 80 + (nights - 2) * 25)
  return {
    target,
    radiusKm,
    hardCutoffKm: Math.round(radiusKm * 1.4),
    legLimitKm: Math.min(110, 75 + (nights - 2) * 10),
    allowLodging: true,
    offBaseMult: 0.75,
  }
}

/**
 * 거점 시군마다 최소 1곳 — 빠진 거점이 있으면 그 시군의 최고 점수 후보를 넣고,
 * 가장 많이 뽑힌 시군의 최저 점수 장소(축제 제외)를 뺀다. 교체할 게 없으면 한 곳을 추가한다.
 */
function ensureEveryBase(
  picked: Place[],
  usedIds: Set<string>,
  scored: { place: Place; score: number }[],
  baseSigungus: number[],
): void {
  const scoreOfId = new Map(scored.map((s) => [s.place.id, s.score]))
  for (const sg of baseSigungus) {
    if (picked.some((p) => p.sigunguCode === sg)) continue
    const cand = scored.find(
      (s) => s.place.sigunguCode === sg && !usedIds.has(s.place.id) && s.place.category !== 'festival',
    )
    if (!cand) continue
    const counts = new Map<number | undefined, number>()
    for (const p of picked) counts.set(p.sigunguCode, (counts.get(p.sigunguCode) ?? 0) + 1)
    let victimIdx = -1
    let victimKey = -Infinity
    picked.forEach((p, i) => {
      if (p.category === 'festival') return
      const cnt = counts.get(p.sigunguCode) ?? 0
      if (cnt <= 1) return // 그 시군의 유일한 장소는 빼지 않는다
      const key = cnt * 1e6 - (scoreOfId.get(p.id) ?? 0) // 많이 뽑힌 시군 우선, 그 안에서 저점수
      if (key > victimKey) {
        victimKey = key
        victimIdx = i
      }
    })
    if (victimIdx === -1) {
      picked.push(cand.place)
    } else {
      usedIds.delete(picked[victimIdx].id)
      picked[victimIdx] = cand.place
    }
    usedIds.add(cand.place.id)
  }
}

/**
 * FR-03·04·16·17·18·21 — 코스 자동 생성 진입점.
 * 후보 점수화 → 카테고리 다양성 슬롯 채우기 → NN+2-opt 정렬 → 거리·시간 계산.
 */
export function generateCourse(opts: GenerateOptions): Course {
  const {
    festivals,
    baseSigungus,
    duration,
    dateRange,
    favorites = [],
    pinned = [],
    rainHint,
    companions = [],
    lang,
    title,
    variety = 0,
  } = opts
  const popularKeys = (opts.popularNames ?? []).map(nameKey).filter(Boolean)
  // 맛집은 방문지로 뽑지 않는다 — 동선이 정해진 뒤 가까운 곳을 식사 후보로 붙인다.
  const restaurants = opts.candidates.filter((c) => c.category === 'restaurant')
  const candidates = opts.candidates.filter((c) => c.category !== 'restaurant')

  // profiles 정규화 — profiles[] 우선, 단일 profile 폴백, 둘 다 비면 빈 배열(아무 선택 안 함 → known 디폴트)
  const activeProfiles: CourseProfile[] =
    opts.profiles && opts.profiles.length > 0
      ? opts.profiles
      : opts.profile
        ? [opts.profile]
        : []
  const primaryProfile: CourseProfile = activeProfiles[0] ?? DEFAULT_PROFILE
  const hasFestivalLink = activeProfiles.includes('festival_link')
  const hiddenMode = opts.hiddenMode ?? activeProfiles.includes('hidden_gb')

  if (candidates.length === 0) {
    return emptyCourse({ ...opts, profile: primaryProfile, hiddenMode })
  }

  // 멀티 프로필 — 카테고리별 max 가중치 머지. hiddenAreaBonus 도 max.
  const weights: ProfileWeights = mergeWeights(
    activeProfiles.length > 0 ? activeProfiles : [primaryProfile],
  )
  const baseCenter = opts.baseCenter ?? inferBaseCenter(baseSigungus, candidates)
  const favoriteIds = new Set(favorites.map((f) => f.id))
  const durProfile = durationProfileFor(duration, dateRange)

  // FR-16 — 여행 기간에 겹치는 축제만 후보로. 거점 지역이 정해졌으면 그 시군구의 축제만 연계한다.
  const dateMatched = dateRange
    ? festivals.filter((f) => festivalOverlaps(f, dateRange))
    : festivals.filter((f) => f.eventStartDate && f.eventEndDate)
  // 좌표 누락 축제는 (0,0) — Null Island 로 매핑돼 거리 계산·지도 폴리라인이 폭발하므로 제외.
  const withCoords = dateMatched.filter((f) => f.position.lat !== 0 && f.position.lng !== 0)
  const matchingFestivals =
    baseSigungus.length > 0
      ? withCoords.filter((f) => f.sigunguCode !== undefined && baseSigungus.includes(f.sigunguCode))
      : withCoords

  // 0) Hard cutoff — 부족해도 전체 풀로 한 번에 풀지 않는다(그게 100km 점프의 씨앗).
  //    1.5배 → 2배로 점진 확장하고, 그래도 목표 미만일 때만 전체 폴백.
  const poolFloor = Math.max(durProfile.target * 1.5, 6)
  let workingPool = candidates.filter(
    (c) => haversineKm(baseCenter, c.position) <= durProfile.hardCutoffKm,
  )
  for (const mult of [1.5, 2]) {
    if (workingPool.length >= poolFloor) break
    workingPool = candidates.filter(
      (c) => haversineKm(baseCenter, c.position) <= durProfile.hardCutoffKm * mult,
    )
  }
  if (workingPool.length < durProfile.target) workingPool = candidates

  // 동반자 가중치 — 카테고리 multiplier 병합 + 무장애/반려동물 장소 가산 플래그
  const companionMult = mergeCompanionMult(companions)
  const accessibleMode = companions.includes('accessible')
  const petMode = companions.includes('pet')

  // 1) 점수화
  const scored = workingPool.map((p) => ({
    place: p,
    score:
      scoreOf(p, weights, hiddenMode, favoriteIds, baseCenter, baseSigungus, durProfile, rainHint, companionMult, accessibleMode, petMode) *
      fameMult(p, popularKeys) *
      (variety > 0 ? 1 + Math.random() * variety : 1),
  }))
  scored.sort((a, b) => b.score - a.score)

  // 2) 카테고리 다양성 — 슬롯 채우기
  const desired = durProfile.target
  const quotas = buildQuotasMulti(activeProfiles.length > 0 ? activeProfiles : [primaryProfile], desired, durProfile.allowLodging, hasFestivalLink)
  // 동반자 시그니처 카테고리 슬롯 보장 — 점수 가중만으로는 quota 에 막혀 못 들어오는 걸 보완.
  applyCompanionQuotas(quotas, companions)
  const picked: Place[] = []
  const usedIds = new Set<string>()

  // 0) 운영자가 고정한 장소 — 점수·quota 를 거치지 않고 먼저 자리를 잡는다.
  //    그만큼 해당 카테고리 quota 를 줄여, 고정 장소가 있다고 코스가 길어지지는 않게 한다.
  for (const p of pinned) {
    if (picked.length >= desired) break
    if (usedIds.has(p.id)) continue
    if (!p.position?.lat || !p.position?.lng) continue
    picked.push(p)
    usedIds.add(p.id)
    if (quotas[p.category]) quotas[p.category] = Math.max(0, quotas[p.category]! - 1)
  }

  for (const cat of Object.keys(quotas) as CategoryId[]) {
    const need = quotas[cat]
    if (!need) continue
    const fromCat = scored.filter((s) => s.place.category === cat && !usedIds.has(s.place.id))
    for (let i = 0; i < need && i < fromCat.length; i++) {
      picked.push(fromCat[i].place)
      usedIds.add(fromCat[i].place.id)
    }
  }
  // 축제 — 축제연계 프로필 + 여행 기간에 열리는 축제가 있으면 거점에서 가장 가까운 1개를 예약.
  const chosenFest =
    hasFestivalLink && matchingFestivals.length > 0
      ? matchingFestivals.reduce((best, f) =>
          haversineKm(baseCenter, f.position) < haversineKm(baseCenter, best.position) ? f : best,
        )
      : undefined

  // 부족분은 점수 순으로 보충 (FR-17 — 찜 부족 시 동일 카테고리·인근 보완)
  // 축제 슬롯이 예약돼 있으면 그만큼 비워 둔다 — 보충이 다 채우면 축제가 desired+1 번째로 초과된다.
  const fillTarget = chosenFest ? desired - 1 : desired
  for (const s of scored) {
    if (picked.length >= fillTarget) break
    if (!usedIds.has(s.place.id)) {
      picked.push(s.place)
      usedIds.add(s.place.id)
    }
  }

  if (chosenFest && !usedIds.has(chosenFest.id) && !picked.some((p) => p.category === 'festival')) {
    picked.push(chosenFest)
    usedIds.add(chosenFest.id)
  }
  // 예약 슬롯을 축제로 못 채운 경우(이미 축제 포함 등) 일반 후보로 마저 채운다.
  for (const s of scored) {
    if (picked.length >= desired) break
    if (!usedIds.has(s.place.id)) {
      picked.push(s.place)
      usedIds.add(s.place.id)
    }
  }

  // 2.3) 밤마다 숙소 — 2박 이상이면 모자란 밤만큼 숙소를 더 넣는다(방문지 수는 줄이지 않는다).
  //      후보에 숙소가 더 없으면 있는 만큼만.
  if (durProfile.allowLodging) {
    const nightsCount = daysOf(duration, dateRange) - 1
    let have = picked.filter((p) => LODGING.has(p.category)).length
    for (const s of scored) {
      if (have >= nightsCount) break
      if (!LODGING.has(s.place.category) || usedIds.has(s.place.id)) continue
      picked.push(s.place)
      usedIds.add(s.place.id)
      have++
    }
  }

  // 2.5) 다중 거점 — 거점 시군마다 최소 1곳 보장. 한 거점의 후보가 점수에서 밀려 통째로 빠지면
  //      제목은 "경주시 · 포항시"인데 6곳이 전부 경주인 코스가 된다.
  if (baseSigungus.length > 1) ensureEveryBase(picked, usedIds, scored, baseSigungus)

  // 3) NN 정렬 — 거점 여러 곳이면 시군구별 클러스터로 묶어 점프 최소화. 이후 2-opt 로 총 이동거리 최소화.
  const nnOrdered = clusteredNearestNeighbor(picked, baseCenter, baseSigungus)
  let ordered = twoOptImprove(nnOrdered, baseCenter)

  // 3.5) 동선 위생 — 순서를 잘 짜도 아웃라이어가 뽑혀 있으면 장거리 구간이 남는다.
  ordered = enforceLegLimit(ordered, baseCenter, durProfile.legLimitKm, scored, usedIds, baseSigungus)

  // 3.7) 일차 배정 — 숙소는 그날의 마지막, 축제는 열리는 날에. (당일 코스는 그대로)
  const dayOf = planDays(ordered, baseCenter, daysOf(duration, dateRange), dateRange)
  if (dayOf) ordered = dayOf.map((d) => d.place)

  // 4) 거리 계산
  const items: CourseItem[] = ordered.map((p, i) => {
    const prev = i === 0 ? baseCenter : ordered[i - 1].position
    const d = haversineKm(prev, p.position)
    return { place: p, order: i + 1, distanceFromPrevKm: round1(d), ...(dayOf ? { day: dayOf[i].day } : {}) }
  })
  // 제목은 실제로 들르는 거점만 — 동선 위생에서 한 거점이 통째로 빠지면 "안동·경주"인데 안동만 도는 코스가 된다.
  const visitedBases = baseSigungus.filter((sg) => ordered.some((p) => p.sigunguCode === sg))
  const totalKm = round1(items.reduce((a, it) => a + it.distanceFromPrevKm, 0))

  return {
    id: `course-${Date.now()}`,
    title: title ?? buildAutoTitle(visitedBases.length > 0 ? visitedBases : baseSigungus, primaryProfile, lang),
    baseSigungus,
    baseCenter,
    duration,
    dateRange,
    profile: primaryProfile,
    hiddenMode,
    items,
    totalDistanceKm: totalKm,
    estimatedTravelMinutes: estimateMinutes(totalKm),
    createdAt: new Date().toISOString(),
    lang,
    mealPool: nearestToRoute(restaurants, ordered, 30),
  }
}

/** 동선(방문지 중 가장 가까운 곳)까지의 거리가 짧은 순으로 n곳. 10km 넘게 떨어진 곳은 뺀다. */
function nearestToRoute(pool: Place[], route: Place[], n: number): Place[] {
  if (route.length === 0) return []
  const gap = (p: Place) => Math.min(...route.map((r) => haversineKm(r.position, p.position)))
  return pool
    .map((p) => ({ p, km: gap(p) }))
    .filter((x) => x.km <= 10)
    .sort((a, b) => a.km - b.km)
    .slice(0, n)
    .map((x) => x.p)
}

/**
 * 일차 배정 — 순서만 짠 동선을 날짜별로 나눈다. 순서를 짠 뒤 개수로만 자르면 숙소가 둘째 날 한가운데나
 * 여행 마지막 방문지로 오고, 축제가 아직 열리지 않은 날에 놓인다.
 *  - 숙소(한옥·템플스테이)는 밤 수만큼 각 날의 마지막에 둔다. 남는 숙소 카테고리 장소는 일반 방문지로 둔다.
 *  - 축제는 그 날짜에 열리는 날로 옮긴다(여행 기간 안에 열리는 날이 없으면 그대로 둔다).
 * 당일 코스(1일)는 undefined — 호출부가 기존 순서를 그대로 쓴다.
 */
export function planDays(
  route: Place[],
  origin: LatLng,
  totalDays: number,
  range?: DateRange,
): { place: Place; day: number }[] | undefined {
  const days = Math.min(totalDays, route.length)
  if (days <= 1) return undefined
  const lodgings = route.filter((p) => LODGING.has(p.category)).slice(0, days - 1)
  const rest = route.filter((p) => !lodgings.includes(p))

  const build = (seq: Place[]): Place[][] => {
    const pool = [...lodgings]
    const queue = [...seq]
    const chunks: Place[][] = []
    let left = route.length
    for (let d = 0; d < days; d++) {
      const size = Math.ceil(left / (days - d))
      left -= size
      const sleepHere = d < days - 1 && pool.length > 0
      const chunk = queue.splice(0, d === days - 1 ? queue.length : size - (sleepHere ? 1 : 0))
      if (sleepHere) {
        const from = chunk[chunk.length - 1]?.position ?? origin
        pool.sort((a, b) => haversineKm(from, a.position) - haversineKm(from, b.position))
        chunk.push(pool.shift()!)
      }
      chunks.push(chunk)
    }
    return chunks
  }
  // 동선은 어느 쪽 끝에서 출발해도 되므로, 숙소를 끼웠을 때 더 짧은 방향을 고른다.
  const fwd = build(rest)
  const rev = build([...rest].reverse())
  const chunks = pathLength(fwd.flat(), origin) <= pathLength(rev.flat(), origin) ? fwd : rev

  if (range) {
    const startMs = Date.parse(range.start)
    const ymdOfDay = (d: number) => new Date(startMs + d * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '')
    const openOn = (f: Festival, d: number) => f.eventStartDate <= ymdOfDay(d) && ymdOfDay(d) <= f.eventEndDate
    for (let d = 0; d < days; d++) {
      for (const p of [...chunks[d]]) {
        const f = p as Festival
        if (p.category !== 'festival' || !f.eventStartDate || openOn(f, d)) continue
        // 열리는 날 중 가장 가까운 날로 — 그날 숙소 앞(없으면 맨 끝)에 넣는다.
        const target = [...Array(days).keys()].filter((x) => openOn(f, x)).sort((a, b) => Math.abs(a - d) - Math.abs(b - d))[0]
        if (target === undefined) continue
        chunks[d].splice(chunks[d].indexOf(p), 1)
        const dest = chunks[target]
        const last = dest[dest.length - 1]
        dest.splice(last && lodgings.includes(last) ? dest.length - 1 : dest.length, 0, p)
      }
    }
  }
  // 날마다 방문 순서를 다시 고른다 — 전날 마지막(숙소)에서 출발해 오늘 숙소로 끝나는 가장 짧은 순서.
  // 숙소를 끼워 넣으면 전체 동선 기준으로 짠 순서가 그날 기준으로는 돌아가는 길이 된다.
  let prev = origin
  for (const c of chunks) {
    const last = c[c.length - 1]
    const tail = last && lodgings.includes(last) ? c.pop() : undefined
    // ponytail: 전수 탐색 — 하루 7곳(5,040가지)까지만. 그보다 많으면 기존 순서 유지.
    if (c.length > 1 && c.length <= 7) {
      let best = c.slice()
      let bestLen = Infinity
      const walk = (done: Place[], todo: Place[]) => {
        if (todo.length === 0) {
          const len = pathLength(tail ? [...done, tail] : done, prev)
          if (len < bestLen) {
            bestLen = len
            best = done.slice()
          }
          return
        }
        todo.forEach((p, i) => walk([...done, p], [...todo.slice(0, i), ...todo.slice(i + 1)]))
      }
      walk([], c)
      c.splice(0, c.length, ...best)
    }
    if (tail) c.push(tail)
    prev = c[c.length - 1]?.position ?? prev
  }
  // 빈 날은 건너뛰어 일차 번호가 이어지게 한다.
  return chunks.filter((c) => c.length > 0).flatMap((c, i) => c.map((place) => ({ place, day: i + 1 })))
}

/** FR-19 — 코스 편집 후 거리/시간 재계산 */
export function recomputeCourse(c: Course, baseCenter?: LatLng): Course {
  if (c.items.length === 0) return { ...c, totalDistanceKm: 0, estimatedTravelMinutes: 0 }
  // 편집 후에도 원본과 동일 기준점에서 거리 합을 내도록 거점 중심을 우선 사용.
  const start = baseCenter ?? c.baseCenter ?? c.items[0].place.position
  const items: CourseItem[] = c.items.map((it, i) => {
    const prev = i === 0 ? start : c.items[i - 1].place.position
    return { ...it, order: i + 1, distanceFromPrevKm: round1(haversineKm(prev, it.place.position)) }
  })
  const totalKm = round1(items.reduce((a, it) => a + it.distanceFromPrevKm, 0))
  return {
    ...c,
    items,
    totalDistanceKm: totalKm,
    estimatedTravelMinutes: estimateMinutes(totalKm),
  }
}

/**
 * 코스 재최적화 — 협업으로 순서 없이 추가된 장소들을 NN + 2-opt 로 다시 정렬한다.
 * recomputeCourse 와 달리 순서 자체를 바꾼다. 협업 메타(addedBy/votes)는 place.id 로 보존.
 */
export function reoptimizeCourse(c: Course, baseCenter?: LatLng): Course {
  if (c.items.length === 0) return recomputeCourse(c, baseCenter)
  const start =
    baseCenter ?? c.baseCenter ?? inferBaseCenter(c.baseSigungus, c.items.map((it) => it.place))
  const metaById = new Map(c.items.map((it) => [it.place.id, it]))
  const places = c.items.map((it) => it.place)
  const nnOrdered = clusteredNearestNeighbor(places, start, c.baseSigungus)
  const ordered = twoOptImprove(nnOrdered, start)
  const items: CourseItem[] = ordered.map((p, i) => {
    const prev = i === 0 ? start : ordered[i - 1].position
    // 순서가 바뀌므로 일차 배정은 버린다 — 남기면 섞인 day 값대로 날이 조각난다.
    const { day: _day, ...meta } = metaById.get(p.id) ?? ({} as CourseItem)
    void _day
    return {
      ...meta,
      place: p,
      order: i + 1,
      distanceFromPrevKm: round1(haversineKm(prev, p.position)),
    }
  })
  const totalKm = round1(items.reduce((a, it) => a + it.distanceFromPrevKm, 0))
  return {
    ...c,
    baseCenter: start,
    items,
    totalDistanceKm: totalKm,
    estimatedTravelMinutes: estimateMinutes(totalKm),
  }
}

/**
 * 두 코스 union 머지 — 협업 동시 편집 충돌 완화용. 장소·투표·기여자는 합집합,
 * addedBy 는 먼저 추가한 쪽(base) 우선. 머지 후 reoptimizeCourse 로 동선을 다시 짠다.
 */
export function mergeCourses(base: Course, incoming: Course): Course {
  const map = new Map<string, CourseItem>()
  for (const it of base.items) map.set(it.place.id, it)
  for (const it of incoming.items) {
    const ex = map.get(it.place.id)
    if (!ex) {
      map.set(it.place.id, it)
      continue
    }
    const votes = Array.from(new Set([...(ex.votes ?? []), ...(it.votes ?? [])]))
    map.set(it.place.id, {
      ...ex,
      votes: votes.length > 0 ? votes : undefined,
      addedBy: ex.addedBy ?? it.addedBy,
    })
  }
  const contributors = mergeContributors(base.contributors, incoming.contributors)
  const companionsByContributor = {
    ...(base.companionsByContributor ?? {}),
    ...(incoming.companionsByContributor ?? {}),
  }
  const merged: Course = {
    ...base,
    title: base.title || incoming.title,
    items: [...map.values()],
    contributors,
    companionsByContributor:
      Object.keys(companionsByContributor).length > 0 ? companionsByContributor : undefined,
  }
  return reoptimizeCourse(merged)
}

/** 기여자 목록 합집합 — id 기준 중복 제거, 먼저 등장한 쪽의 name/color 보존. */
function mergeContributors(
  a: CollabContributor[] = [],
  b: CollabContributor[] = [],
): CollabContributor[] | undefined {
  const map = new Map<string, CollabContributor>()
  for (const c of [...a, ...b]) if (!map.has(c.id)) map.set(c.id, c)
  const list = [...map.values()]
  return list.length > 0 ? list : undefined
}

/** 하트 투표 토글 — 순서는 바꾸지 않는다(투표는 동선이 아니라 선호 강조용). updatedAt 만 갱신. */
export function toggleVote(course: Course, placeId: string, contributorId: string): Course {
  const items = course.items.map((it) => {
    if (it.place.id !== placeId) return it
    const votes = it.votes ?? []
    const has = votes.includes(contributorId)
    const next = has ? votes.filter((v) => v !== contributorId) : [...votes, contributorId]
    return { ...it, votes: next.length > 0 ? next : undefined }
  })
  return { ...course, items, updatedAt: new Date().toISOString() }
}

/** 동반자 프로필 블렌딩 — 기여자들이 각자 고른 동반자를 합집합으로 모아 일행 맞춤 재추천에 쓴다. */
export function blendCompanions(course: Course): Companion[] {
  const byC = course.companionsByContributor
  if (!byC) return []
  const set = new Set<Companion>()
  for (const list of Object.values(byC)) for (const c of list) set.add(c)
  return [...set]
}

// ─── helpers ───────────────────────────────────────────────────────────────

function scoreOf(
  p: Place,
  w: ProfileWeights,
  hiddenMode: boolean,
  favIds: Set<string>,
  baseCenter: LatLng,
  baseSigungus: number[],
  durProfile: DurationProfile,
  rainHint?: RainHint,
  companionMult?: Partial<Record<CategoryId, number>>,
  accessibleMode?: boolean,
  petMode?: boolean,
): number {
  const catWeight = (w as unknown as Record<CategoryId, number>)[p.category] ?? 1.0
  let score = catWeight

  // 동반자 카테고리 가중치 (친구·연인·아이·부모님·반려동물)
  if (companionMult) {
    const cm = companionMult[p.category]
    if (cm) score *= cm
  }

  // 무장애 여행 — 휠체어 접근/무장애 정보가 있는 장소에 가산. 데이터 없으면 그대로(graceful).
  if (accessibleMode) {
    const a = p.accessibility
    if (a?.wheelchair || a?.tour) score *= 1.6
    else score *= 0.85 // 무장애 정보 미확인 장소는 약하게 감점
  }

  if (petMode && p.accessibility?.pet) score *= 1.3

  // 당일치기는 숙박 카테고리(한옥/템플스테이) 점수 거의 0 — quota 외 자리에서도 안 뽑히게.
  if (!durProfile.allowLodging && (p.category === 'hanok' || p.category === 'templestay')) {
    score *= 0.05
  }

  // 찜 가중치 (FR-17)
  if (favIds.has(p.id)) score *= 2.5

  // FR-04 — 숨겨진 경북 모드: 데이터랩 실방문자 기반 한적함 보너스.
  // 통계가 아직 안 왔으면 보너스 없이(= 모든 시군 동일하게) 간다 — 추정 가중치로 순위를 만들지 않는다.
  if (hiddenMode || w.hiddenAreaBonus > 1) {
    if (p.sigunguCode) {
      const boost = visitorBoostFor(p.sigunguCode)
      if (boost !== undefined) score *= 1 + boost * w.hiddenAreaBonus
    }
  }

  // 날씨 가중치 — 비 오는 날 실내 카테고리 우선
  if (rainHint) {
    const mult = RAIN_MULT[rainHint][p.category]
    if (mult) score *= mult
  }

  // 거점 시군구 외부 — duration 별로 점수 곱 (당일치기 0.15, 1박2일 0.45, 2박3일 0.65)
  if (baseSigungus.length > 0 && p.sigunguCode && !baseSigungus.includes(p.sigunguCode)) {
    score *= durProfile.offBaseMult
  }

  // 거점 반경 초과 — 선형 감점. 반경의 2배 이상이면 거의 0(0.05 floor).
  const distKm = haversineKm(baseCenter, p.position)
  if (distKm > durProfile.radiusKm) {
    const over = distKm / durProfile.radiusKm
    score *= Math.max(0.05, 1 - (over - 1) * 0.6)
  }

  return score
}

function festivalOverlaps(f: Festival, range: DateRange): boolean {
  const start = isoToYmd(range.start)
  const end = isoToYmd(range.end)
  // 일정에 편입하는 축제는 실제 기간이 겹쳐야 한다 — 목록 노출(±7일 여유)과 달리
  // 여유를 주면 도착 전에 끝난 축제가 코스에 들어간다.
  return !(f.eventEndDate < start || f.eventStartDate > end)
}

function buildQuotas(
  profile: CourseProfile,
  total: number,
  allowLodging: boolean,
): Record<CategoryId, number> {
  // FR-03 — 숙박 1 / 서원·사찰 1~2 / 전통체험 1~2 / 시장·향토 1 / 축제(선택).
  // allowLodging=false (당일치기) 면 hanok/templestay 는 0 으로 강제, 그 자리를 관람형으로 메꿈.
  const base: Record<CategoryId, number> = {
    hanok: allowLodging ? 1 : 0,
    templestay: 0,
    seowon: 1,
    temple: 1,
    experience: 1,
    market: 1,
    restaurant: 0,
    trail: 0,
    attraction: 0,
    festival: 0,
  }
  if (profile === 'temple_healing') {
    base.templestay = allowLodging ? 1 : 0
    base.hanok = 0
    base.temple = 2
  }
  if (profile === 'hanok_emotion') {
    base.hanok = allowLodging ? 1 : 0
    base.seowon = 2
    // 당일치기 한옥감성 → 한옥 못 가는 대신 attraction(한옥마을 등) 한 자리 추가
    if (!allowLodging) base.attraction = 1
  }
  if (profile === 'experience_focus') {
    base.experience = 2
  }
  if (profile === 'known_gb') {
    // 대표 코스 — 정석 관광지 자리 한 칸 추가
    base.attraction = Math.max(base.attraction, 1)
  }
  // 남는 자리는 attraction 으로 (한옥마을·관광지 류)
  const sum = Object.values(base).reduce((a, b) => a + b, 0)
  base.attraction = Math.max(base.attraction, total - sum)
  return base
}

/** 멀티프로필 quota — 프로필별 quota 를 카테고리 max 로 합치고, total 초과분은 우선순위 낮은 쪽부터 깎는다. */
function buildQuotasMulti(
  profiles: CourseProfile[],
  total: number,
  allowLodging: boolean,
  hasFestivalLink: boolean,
): Record<CategoryId, number> {
  const merged: Record<CategoryId, number> = {
    hanok: 0, templestay: 0, seowon: 0, temple: 0, experience: 0,
    market: 0, restaurant: 0, trail: 0, attraction: 0, festival: 0,
  }
  for (const prof of profiles) {
    const q = buildQuotas(prof, total, allowLodging)
    for (const cat of Object.keys(merged) as CategoryId[]) {
      merged[cat] = Math.max(merged[cat], q[cat])
    }
  }
  // 축제 자리는 hasFestivalLink 일 때만 1 (엔진에서 따로 강제 push 함). quota 에 명시할 필요 없음.
  merged.festival = 0
  // 슬롯 캡 — total 을 넘으면 점진적으로 줄이기 (attraction 부터 깎고, 그래도 넘으면 trail/experience 순)
  let sum = Object.values(merged).reduce((a, b) => a + b, 0)
  const order: CategoryId[] = ['attraction', 'trail', 'experience', 'market', 'temple', 'seowon']
  let i = 0
  while (sum > total && i < order.length * 3) {
    const cat = order[i % order.length]
    if (merged[cat] > 0) {
      merged[cat] -= 1
      sum -= 1
    }
    i++
  }
  // 슬롯이 비어 있으면 attraction 으로 메꿈 (축제 자리는 엔진에서 별도 추가)
  const slotsForFest = hasFestivalLink ? 1 : 0
  if (sum + slotsForFest < total) {
    merged.attraction += total - sum - slotsForFest
  }
  return merged
}

/**
 * 동반자 시그니처 카테고리 quota 보장 — 선호 카테고리 슬롯이 0이면 1을 주고 filler 에서 1을 뺀다.
 * 점수 multiplier 만으로는 quota 에 막혀 못 들어오는 카테고리를 실제로 노출시키기 위함.
 */
const COMPANION_QUOTA: Partial<Record<Companion, CategoryId[]>> = {
  pet: ['trail'],
  solo: ['trail'],
  couple: ['trail'],
  kids: ['experience'],
  parents: ['market'],
}
function applyCompanionQuotas(quotas: Record<CategoryId, number>, companions: Companion[]): void {
  // 동반자에게 맞지 않는 카테고리(가중치 1 미만 — 아이+서원, 반려동물+사찰 등)는 자리를 보장하지 않는다.
  // 점수만 깎고 quota 를 두면 감점된 채로 한 자리를 그대로 차지한다.
  const mult = mergeCompanionMult(companions)
  for (const cat of Object.keys(mult) as CategoryId[]) {
    if (mult[cat]! < 1 && quotas[cat] > 0) {
      quotas.attraction += quotas[cat]
      quotas[cat] = 0
    }
  }
  for (const comp of companions) {
    const cats = COMPANION_QUOTA[comp]
    if (!cats) continue
    for (const cat of cats) {
      if (quotas[cat] >= 1) continue
      const donor: CategoryId =
        quotas.attraction > 0
          ? 'attraction'
          : (Object.keys(quotas) as CategoryId[])
              .filter((c) => c !== cat)
              .sort((a, b) => quotas[b] - quotas[a])[0]
      if (donor && quotas[donor] > 0) {
        quotas[donor] -= 1
        quotas[cat] = 1
      }
    }
  }
}

/** 멀티프로필 가중치 머지 — 카테고리별 max. hiddenAreaBonus 도 max. */
function mergeWeights(profiles: CourseProfile[]): ProfileWeights {
  const cats: CategoryId[] = ['hanok', 'templestay', 'seowon', 'temple', 'experience', 'market', 'trail', 'attraction', 'festival']
  const result = { hiddenAreaBonus: 0 } as ProfileWeights
  for (const cat of cats) {
    let m = 0
    for (const prof of profiles) {
      const w = PROFILE_WEIGHTS[prof] as unknown as Record<CategoryId, number>
      if (w[cat] > m) m = w[cat]
    }
    ;(result as unknown as Record<CategoryId, number>)[cat] = m || 1.0
  }
  for (const prof of profiles) {
    const b = PROFILE_WEIGHTS[prof].hiddenAreaBonus
    if (b > result.hiddenAreaBonus) result.hiddenAreaBonus = b
  }
  return result
}

/**
 * 거점이 여러 시군구일 때 — 클러스터(시군구) 단위 NN 정렬로 시군구 간 점프를 줄인다.
 * '기타' 클러스터는 마지막. 거점이 1개거나 baseSigungus 가 비면 단순 NN 과 동일.
 */
function clusteredNearestNeighbor(
  places: Place[],
  origin: LatLng,
  baseSigungus: number[],
): Place[] {
  if (places.length === 0) return []
  if (baseSigungus.length <= 1) return nearestNeighborOrder(places, origin)

  const groups = new Map<number | 'other', Place[]>()
  for (const sg of baseSigungus) groups.set(sg, [])
  groups.set('other', [])
  for (const p of places) {
    const key =
      p.sigunguCode && baseSigungus.includes(p.sigunguCode) ? p.sigunguCode : 'other'
    groups.get(key)!.push(p)
  }

  // 비어 있는 그룹 제거하고, 거점→그룹 centroid 거리 순으로 클러스터 방문 순서 결정
  const clusters = [...groups.entries()]
    .filter(([, list]) => list.length > 0)
    .map(([key, list]) => ({
      key,
      list,
      center: centroid(list.map((p) => p.position)),
    }))

  // 'other' 는 끝으로 미루고, 나머지는 NN 으로 클러스터 순회
  const otherCluster = clusters.find((c) => c.key === 'other')
  const baseClusters = clusters.filter((c) => c.key !== 'other')

  const ordered: Place[] = []
  let cur = origin
  const remaining = [...baseClusters]
  while (remaining.length > 0) {
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(cur, remaining[i].center)
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    const cluster = remaining.splice(bestIdx, 1)[0]
    const inner = nearestNeighborOrder(cluster.list, cur)
    ordered.push(...inner)
    cur = inner.length > 0 ? inner[inner.length - 1].position : cluster.center
  }
  if (otherCluster) {
    const inner = nearestNeighborOrder(otherCluster.list, cur)
    ordered.push(...inner)
  }
  return ordered
}

/**
 * 동선 위생 — legLimitKm 초과 구간을 만드는 아웃라이어를 같은 생활권 후보로 교체(같은 카테고리
 * 우선), 대체가 없으면 제거한다. 단 3곳(또는 target-2) 미만으로는 줄이지 않는다 — 후보 풀 전체가
 * 먼 폴백 상황에선 장거리 구간이 빈 코스보다 낫다.
 * 협업 코스(reoptimizeCourse)에는 적용하지 않는다 — 친구가 넣은 장소를 엔진이 말없이 빼면 안 된다.
 */
function enforceLegLimit(
  ordered: Place[],
  origin: LatLng,
  legLimitKm: number,
  scored: { place: Place; score: number }[],
  usedIds: Set<string>,
  baseSigungus: number[],
): Place[] {
  if (ordered.length === 0) return ordered
  let current = [...ordered]
  const minCount = Math.max(3, ordered.length - 2)
  let guard = 0
  while (guard++ < 6) {
    let worstIdx = -1
    let worstLeg = legLimitKm
    let prev = origin
    for (let i = 0; i < current.length; i++) {
      const d = haversineKm(prev, current[i].position)
      if (d > worstLeg) {
        worstLeg = d
        worstIdx = i
      }
      prev = current[i].position
    }
    if (worstIdx === -1) break

    // 아웃라이어 = 구간 양 끝(첫 구간이면 첫 장소만) 중 무게중심에서 먼 쪽
    const endpoints = worstIdx === 0 ? [0] : [worstIdx - 1, worstIdx]
    let outlierIdx = endpoints[0]
    let outlierDist = -1
    for (const idx of endpoints) {
      const others = current.filter((_, k) => k !== idx)
      if (others.length === 0) continue
      const d = haversineKm(centroid(others.map((p) => p.position)), current[idx].position)
      if (d > outlierDist) {
        outlierDist = d
        outlierIdx = idx
      }
    }
    const removed = current[outlierIdx]
    const kept = current.filter((_, k) => k !== outlierIdx)
    if (kept.length === 0) break
    const keptCenter = centroid(kept.map((p) => p.position))

    // 교체 후보 — 점수순, 미사용, 남은 동선 생활권 안. 같은 카테고리 우선.
    const fits = (p: Place) => haversineKm(keptCenter, p.position) <= legLimitKm
    const replacement =
      scored.find(
        (s) => !usedIds.has(s.place.id) && s.place.category === removed.category && fits(s.place),
      ) ?? scored.find((s) => !usedIds.has(s.place.id) && fits(s.place))

    if (replacement) {
      usedIds.add(replacement.place.id)
      current = twoOptImprove(
        clusteredNearestNeighbor([...kept, replacement.place], origin, baseSigungus),
        origin,
      )
    } else if (kept.length >= minCount) {
      // 대체 없으면 제거
      current = twoOptImprove(clusteredNearestNeighbor(kept, origin, baseSigungus), origin)
    } else {
      break // 더 줄일 수 없음 — 현재 동선 수용 (풀 전체가 먼 폴백 케이스)
    }
  }
  return current
}

/** 거점(origin)에서 출발하는 열린 경로의 총 직선 이동거리(km). */
function pathLength(order: Place[], origin: LatLng): number {
  let total = 0
  let prev = origin
  for (const p of order) {
    total += haversineKm(prev, p.position)
    prev = p.position
  }
  return total
}

/**
 * 2-opt — NN 이 남긴 교차(꼬임) 동선을 펴 총 이동거리를 줄인다.
 * 거점 출발 열린 경로 기준(복귀 없음). 장소 수가 적어(4~8) 비용은 무시할 수준.
 */
function twoOptImprove(order: Place[], origin: LatLng): Place[] {
  if (order.length < 3) return order
  let best = [...order]
  let bestLen = pathLength(best, origin)
  let improved = true
  let guard = 0
  while (improved && guard < 60) {
    improved = false
    guard++
    for (let i = 0; i < best.length - 1; i++) {
      for (let j = i + 1; j < best.length; j++) {
        const candidate = [
          ...best.slice(0, i),
          ...best.slice(i, j + 1).reverse(),
          ...best.slice(j + 1),
        ]
        const len = pathLength(candidate, origin)
        if (len + 1e-9 < bestLen) {
          best = candidate
          bestLen = len
          improved = true
        }
      }
    }
  }
  return best
}

function nearestNeighborOrder(places: Place[], origin: LatLng): Place[] {
  const remaining = [...places]
  const ordered: Place[] = []
  let cur = origin
  while (remaining.length > 0) {
    let bestIdx = 0
    let bestDist = Infinity
    for (let i = 0; i < remaining.length; i++) {
      const d = haversineKm(cur, remaining[i].position)
      if (d < bestDist) {
        bestDist = d
        bestIdx = i
      }
    }
    const next = remaining.splice(bestIdx, 1)[0]
    ordered.push(next)
    cur = next.position
  }
  return ordered
}

function inferBaseCenter(baseSigungus: number[], candidates: Place[]): LatLng {
  if (baseSigungus.length > 0) {
    const matching = candidates.filter((c) => c.sigunguCode && baseSigungus.includes(c.sigunguCode))
    if (matching.length > 0) return centroid(matching.map((m) => m.position))
  }
  return centroid(candidates.map((c) => c.position))
}

function centroid(points: LatLng[]): LatLng {
  if (points.length === 0) return { lat: 36.5685, lng: 128.7282 }
  const lat = points.reduce((a, p) => a + p.lat, 0) / points.length
  const lng = points.reduce((a, p) => a + p.lng, 0) / points.length
  return { lat, lng }
}

/**
 * 시군 이름에서 행정 단위 접미사를 뗀다 — "영천시 · 안동시 · 경주시" 처럼
 * 나열하면 제목이 길고 딱딱해진다. "영천·안동·경주" 가 코스 이름으로 읽힌다.
 */
function shortRegionName(name: string): string {
  return name.replace(/(시|군|市|郡)$/, '')
}

function buildAutoTitle(baseSigungus: number[], profile: CourseProfile, lang: Lang): string {
  const names = baseSigungus
    .map((c) => findSigungu(c))
    .filter(Boolean)
    .map((s) => s![lang as 'ko' | 'en' | 'ja' | 'zh'])
    .map((n) => (lang === 'en' ? n : shortRegionName(n)))
    // 거점이 넷 이상이면 앞의 셋만 — 그 이상은 제목에서 의미가 없다.
    .slice(0, 3)
  const fallbackRegion: Record<Lang, string> = { ko: '경북', en: 'Gyeongbuk', ja: '慶北', zh: '庆北' }
  const head = names.length > 0 ? names.join('·') : fallbackRegion[lang]
  const tail: Record<CourseProfile, Record<Lang, string>> = {
    known_gb:         { ko: '대표 코스',       en: 'Signature',           ja: '定番コース',   zh: '经典路线' },
    hanok_emotion:    { ko: '한옥의 결',       en: 'Hanok Lines',         ja: '韓屋の趣',     zh: '韩屋纹理' },
    temple_healing:   { ko: '템플 힐링',       en: 'Temple Healing',      ja: 'テンプル癒し', zh: '寺院疗愈' },
    experience_focus: { ko: '전통체험',         en: 'Tradition',           ja: '伝統体験',     zh: '传统体验' },
    festival_link:    { ko: '축제 연계',        en: 'Festival',            ja: '祭り連携',     zh: '庆典' },
    hidden_gb:        { ko: '한적한 경북',      en: 'Quiet Gyeongbuk',     ja: '静かな慶北',   zh: '静谧庆北' },
  }
  const tailText = tail[profile][lang]
  // 거점이 없어 "경북" 으로 떨어졌는데 프로필 문구에도 지역명이 들어 있으면
  // "경북 한적한 경북" 처럼 겹친다 — 그때는 프로필 문구만 쓴다.
  if (names.length === 0 && tailText.includes(fallbackRegion[lang])) return tailText
  // 영문은 "Hanok Lines · Andong" 이 자연스럽고, 한·일·중은 지역이 앞에 온다.
  return lang === 'en' ? `${tailText} · ${head}` : `${head} ${tailText}`
}

function round1(n: number) {
  return Math.round(n * 10) / 10
}

function emptyCourse(opts: GenerateOptions): Course {
  return {
    id: `course-${Date.now()}`,
    title: opts.title ?? '',
    baseSigungus: opts.baseSigungus,
    duration: opts.duration,
    dateRange: opts.dateRange,
    profile: opts.profile,
    hiddenMode: opts.hiddenMode ?? false,
    items: [],
    totalDistanceKm: 0,
    estimatedTravelMinutes: 0,
    createdAt: new Date().toISOString(),
    lang: opts.lang,
  }
}
