// 이 모듈은 서버(api/course.ts)에서도 번들돼 실행된다 — 서버 번들러는 경로 별칭을 모르므로 상대 경로 + .js 확장자로,
// 그리고 브라우저 전용 모듈(axios·IndexedDB·React)을 끌고 오지 않는 순수 모듈만 import 한다.
import { PROFILE_WEIGHTS, type ProfileWeights } from '../constants/profileWeights.js'
import { findSigungu, isInGyeongbuk } from '../constants/sigungu.js'
import { visitorBoostFor } from './visitorIndex.js'
import { isoToYmd } from './ymd.js'
import { estimateMinutes, haversineKm } from './geo.js'
import { CATEGORY_STAY_MINUTES, DAY_BUDGET_MIN, LODGING, daysOf, splitIntoDays } from './itinerary.js'
import { closedOn, ymdOfDay as ymdOfDayIso } from './openInfo.js'
import type { RainHint } from './rainHint.js'
import type {
  CategoryId,
  CollabContributor,
  Companion,
  Course,
  CourseItem,
  CourseNote,
  PickReason,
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
  // 세계유산은 연관 관광지 1위와 같은 급으로 — 1.5배면 석굴암이 인기 목록에 든 일반 관광지에 늘 밀린다.
  if (p.name.includes('유네스코')) m *= 1.8
  const idx = popularRank(p, popularKeys)
  if (idx >= 0) m *= 1.8 - 0.8 * (idx / popularKeys.length)
  if (p.thumbnail) m *= 1.1
  return m
}

/** 연관 관광지 순위(0부터). 목록에 없으면 -1. */
function popularRank(p: Place, popularKeys: string[]): number {
  const key = nameKey(p.name)
  if (key.length < 2) return -1
  // 짧은 쪽이 3자 미만이면 부분일치가 우연히 맞는다("경주" 등) — 완전일치만 인정.
  // 부분일치는 앞에 지역명이 붙은 경우만("경주 불국사" ↔ "불국사"). 아무 데나 포함이면 "불국사한옥팜스테이"가
  // 불국사의 인기를 가져가 석굴암을 밀어낸다.
  return popularKeys.findIndex((k) => k === key || (Math.min(k.length, key.length) >= 3 && (k.endsWith(key) || key.endsWith(k))))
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

/** 울릉군 — 배로만 닿는 섬이라 내륙 시·군과 하루 동선으로 묶지 않는다. */
const ULLEUNG = 17

/**
 * 거점 시군마다 최소 개수 — 모자란 거점이 있으면 그 시군의 최고 점수 후보를 넣고,
 * 가장 많이 뽑힌 시군의 최저 점수 장소(축제 제외)를 뺀다. 교체할 게 없으면 한 곳을 추가한다.
 */
function ensureEveryBase(
  picked: Place[],
  usedIds: Set<string>,
  scored: { place: Place; score: number }[],
  baseSigungus: number[],
  keepIds: Set<string>,
  /** 시군마다 채울 최소 개수 — 목표 ÷ (거점 수 + 1). 2곳·6곳이면 2곳씩, 3곳·8곳이면 2곳씩은 보장 */
  minEach: number,
): void {
  const scoreOfId = new Map(scored.map((s) => [s.place.id, s.score]))
  const countOf = (sg: number | undefined) => picked.filter((p) => p.sigunguCode === sg).length
  for (const sg of baseSigungus) {
    for (let guard = 0; guard < minEach && countOf(sg) < minEach; guard++) {
      const cand = scored.find(
        (s) => s.place.sigunguCode === sg && !usedIds.has(s.place.id) && s.place.category !== 'festival',
      )
      if (!cand) break
      let victimIdx = -1
      let victimKey = -Infinity
      picked.forEach((p, i) => {
        // 축제·고정 장소·숙소는 빼지 않는다(숙소를 빼면 잘 곳이 모자란 밤이 생긴다)
        if (p.category === 'festival' || LODGING.has(p.category) || keepIds.has(p.id) || p.sigunguCode === sg) return
        const cnt = countOf(p.sigunguCode)
        if (cnt <= minEach) return // 다른 시군을 최소 개수 아래로 내리지 않는다
        const key = cnt * 1e6 - (scoreOfId.get(p.id) ?? 0) // 많이 뽑힌 시군 우선, 그 안에서 저점수
        if (key > victimKey) {
          victimKey = key
          victimIdx = i
        }
      })
      if (victimIdx === -1) {
        if (countOf(sg) > 0) break // 뺄 곳이 없으면 1곳까지만 추가로 넣는다
        picked.push(cand.place)
      } else {
        usedIds.delete(picked[victimIdx].id)
        picked[victimIdx] = cand.place
      }
      usedIds.add(cand.place.id)
    }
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
  // "환호공원/스페이스워크"·"소노캄/경주" 처럼 '/' 뒤는 부속 표기라 앞부분만 쓴다.
  const popularKeys = (opts.popularNames ?? []).map((n) => nameKey(n.split('/')[0])).filter(Boolean)
  // 맛집은 방문지로 뽑지 않는다 — 동선이 정해진 뒤 가까운 곳을 식사 후보로 붙인다.
  // 좌표가 경북 밖인 후보는 버린다 — TourAPI 에 좌표 (0,0) 인 장소가 섞여 오는데(경주 월성 등), 그대로 두면
  // 거점 중심(후보 좌표 평균)이 수십 km 밀려 반경 계산이 통째로 어긋난다(경주 중심이 고령 부근으로 갔다).
  const located = opts.candidates.filter((c) => c.position && isInGyeongbuk(c.position))
  const restaurants = located.filter((c) => c.category === 'restaurant')
  // 축제도 후보에서 뺀다 — 관광정보 검색에 날짜 없는 축제가 섞여 와, 12월 코스에 10월 축제가 방문지로 들어갔다.
  // 축제는 기간을 확인한 festivals 에서만 고른다.
  // 단, 찜 코스(날짜 없이 찜한 것만으로 짜는 경로)에서 찜한 축제 유형 장소는 남긴다 — 사용자가 직접 고른 곳이다.
  const keepFest = new Set(dateRange ? [] : favorites.map((f) => f.id))
  let candidates = located.filter((c) => c.category !== 'restaurant' && (c.category !== 'festival' || keepFest.has(c.id)))

  // 확인된 휴무 — 여행 기간 내내 쉬는 곳은 후보에서 뺀다(지켜야 하는 조건). 휴무 정보가 없는 곳은 그대로 두고 결과에서 '확인 필요'로 보인다.
  const notes: CourseNote[] = []
  const tripYmds = dateRange ? Array.from({ length: daysOf(duration, dateRange) }, (_, d) => ymdOfDayIso(dateRange.start, d + 1)) : []
  const pinnedIds = new Set(pinned.map((p) => p.id))
  const beforeClosed = candidates.length
  if (tripYmds.length > 0) {
    candidates = candidates.filter((c) => pinnedIds.has(c.id) || !tripYmds.every((y) => closedOn(c.restDate, y) === true))
  }
  if (candidates.length < beforeClosed) notes.push({ code: 'closedSkipped', n: beforeClosed - candidates.length })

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

  // 여러 거점 — 함께 돌 수 있는 시·군만 남긴다. 시·군 중심끼리 구간 상한의 2배 넘게 떨어져 있으면(울릉은 항상)
  // 먼저 고른 쪽을 기준으로 나머지를 뺀다. 섞어 두면 한두 곳만 끼어 200km 구간이 생기거나 한쪽이 1곳만 남는다.
  const baseCenters = new Map<number, LatLng>()
  for (const sg of baseSigungus) {
    const ps = candidates.filter((c) => c.sigunguCode === sg)
    if (ps.length > 0) baseCenters.set(sg, centroid(ps.map((p) => p.position)))
  }
  if (baseCenters.size > 1) {
    const reach = durationProfileFor(duration, dateRange).legLimitKm * 2
    const order = baseSigungus.filter((sg) => baseCenters.has(sg))
    const first = baseCenters.get(order[0])!
    for (const sg of order.slice(1)) {
      if (sg === ULLEUNG || order[0] === ULLEUNG || haversineKm(first, baseCenters.get(sg)!) > reach) baseCenters.delete(sg)
    }
    candidates = candidates.filter((c) => c.sigunguCode === undefined || !baseSigungus.includes(c.sigunguCode) || baseCenters.has(c.sigunguCode))
  }
  // 이후 계산은 남은 거점만 쓴다(결과의 baseSigungus 는 사용자가 고른 그대로 둔다).
  const bases = baseSigungus.filter((sg) => baseCenters.has(sg) || baseCenters.size === 0)

  // 멀티 프로필 — 카테고리별 max 가중치 머지. hiddenAreaBonus 도 max.
  const weights: ProfileWeights = mergeWeights(
    activeProfiles.length > 0 ? activeProfiles : [primaryProfile],
  )
  const baseCenter = opts.baseCenter ?? inferBaseCenter(bases, candidates)
  const favoriteIds = new Set(favorites.map((f) => f.id))
  const durProfile = durationProfileFor(duration, dateRange)

  // FR-16 — 여행 기간에 겹치는 축제만 후보로. 거점 지역이 정해졌으면 그 시군구의 축제만 연계한다.
  const dateMatched = dateRange
    ? festivals.filter((f) => festivalOverlaps(f, dateRange))
    : festivals.filter((f) => f.eventStartDate && f.eventEndDate)
  // 좌표 누락 축제는 (0,0) — Null Island 로 매핑돼 거리 계산·지도 폴리라인이 폭발하므로 제외.
  const withCoords = dateMatched.filter((f) => f.position.lat !== 0 && f.position.lng !== 0)
  const matchingFestivals =
    bases.length > 0
      ? withCoords.filter((f) => f.sigunguCode !== undefined && bases.includes(f.sigunguCode))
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
  // 거점이 여럿이면 고른 시·군의 후보는 반경 밖이어도 남긴다 — 중심(후보 평균)에서 먼 쪽 시·군이 통째로 잘려,
  // 안동+경주를 골라도 한쪽만 도는 코스가 됐다(다중 거점의 36%).
  else if (bases.length > 1) {
    const inPool = new Set(workingPool.map((c) => c.id))
    workingPool = [...workingPool, ...candidates.filter((c) => !inPool.has(c.id) && c.sigunguCode !== undefined && bases.includes(c.sigunguCode))]
  }

  // 동반자 가중치 — 카테고리 multiplier 병합 + 무장애/반려동물 장소 가산 플래그
  const companionMult = mergeCompanionMult(companions)
  const accessibleMode = companions.includes('accessible')
  const petMode = companions.includes('pet')

  // 1) 점수화
  const scored = workingPool.map((p) => ({
    place: p,
    score:
      // 거점이 여럿이면 거리 감점은 그 장소가 속한 시·군의 중심 기준 — 전체 평균 기준이면 후보가 많은 시·군 쪽으로 중심이 쏠려
      // 다른 시·군은 전부 '먼 곳'이 되고 1곳만 남는다.
      scoreOf(p, weights, hiddenMode, favoriteIds, (bases.length > 1 && p.sigunguCode !== undefined && baseCenters.get(p.sigunguCode)) || baseCenter, bases, durProfile, rainHint, companionMult, accessibleMode, petMode) *
      fameMult(p, popularKeys) *
      (variety > 0 ? 1 + Math.random() * variety : 1),
  }))
  scored.sort((a, b) => b.score - a.score)

  // 2) 카테고리 다양성 — 슬롯 채우기
  const desired = durProfile.target
  const quotas = buildQuotasMulti(activeProfiles.length > 0 ? activeProfiles : [primaryProfile], desired, durProfile.allowLodging, hasFestivalLink)
  // 동반자 시그니처 카테고리 슬롯 보장 — 점수 가중만으로는 quota 에 막혀 못 들어오는 걸 보완.
  applyCompanionQuotas(quotas, companions)
  const quotaCats = new Set((Object.keys(quotas) as CategoryId[]).filter((c) => quotas[c]))
  const picked: Place[] = []
  const usedIds = new Set<string>()
  // 같은 유형에서 이름이 같은 곳(원본에 id 만 다른 같은 장소), 30m 안에 붙은 숙소(한 건물의 두 숙소)는 한 번만.
  // 지역명만 앞에 붙은 같은 곳("왜관시장" ↔ "칠곡 왜관시장 (1, 6일)")도 300m 안이면 같은 장소로 본다.
  const sameName = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 3 && (a.endsWith(b) || b.endsWith(a)))
  const clashes = (p: Place) =>
    picked.some(
      (q) =>
        // 같은 자리(300m 안)에 이름이 같으면 유형이 달라도 같은 곳이다 — 한 고택이 관광지와 숙소로 따로 등록돼 있다.
        (haversineKm(q.position, p.position) < 0.3 && sameName(nameKey(q.name), nameKey(p.name))) ||
        (q.category === p.category &&
          (nameKey(q.name) === nameKey(p.name) || (LODGING.has(p.category) && haversineKm(q.position, p.position) < 0.03))),
    )

  const sameSpot = (p: Place, among: Place[]) =>
    among.some((q) => haversineKm(q.position, p.position) < 0.3 && sameName(nameKey(q.name), nameKey(p.name)))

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

  // 축제 — 축제연계 프로필 + 여행 기간에 열리는 축제가 있으면 거점에서 가장 가까운 1개를 예약.
  const chosenFest =
    hasFestivalLink && matchingFestivals.length > 0
      ? matchingFestivals.reduce((best, f) =>
          haversineKm(baseCenter, f.position) < haversineKm(baseCenter, best.position) ? f : best,
        )
      : undefined
  // 축제 자리가 예약돼 있으면 그만큼 비워 둔다 — quota·보충이 목표를 다 채우면 축제가 한 곳 초과로 붙는다(당일 4곳 목표에 5곳).
  const fillTarget = chosenFest ? desired - 1 : desired

  const knownOnly = popularKeys.length > 0 && activeProfiles.every((p) => p === 'known_gb')
  for (const cat of Object.keys(quotas) as CategoryId[]) {
    const need = quotas[cat]
    if (!need) continue
    // 목표 개수에서 멈춘다 — 고정 장소가 quota 없는 유형이면 그만큼 초과됐다(당일 4곳 목표에 7곳).
    // 대표 코스만 골랐고 인기 신호가 있으면, 서원·시장 자리는 알려진 곳(세계유산·연관 관광지)에만 준다 — 경주향교·성동시장이
    // 자리를 차지해 당일 코스에 첨성대·동궁과 월지가 못 들어갔다. 소수서원·풍기인삼시장처럼 알려진 곳은 그대로 자리를 받는다.
    const famousOnly = knownOnly && (cat === 'seowon' || cat === 'market')
    const fromCat = scored.filter(
      (s) =>
        s.place.category === cat &&
        !usedIds.has(s.place.id) &&
        (!famousOnly || s.place.name.includes('유네스코') || popularRank(s.place, popularKeys) >= 0),
    )
    let got = 0
    for (const s of fromCat) {
      // 목표 개수에서 멈춘다 — 고정 장소가 quota 없는 유형이면 그만큼 초과됐다(당일 4곳 목표에 7곳).
      if (got >= need || picked.length >= fillTarget) break
      if (clashes(s.place)) continue
      picked.push(s.place)
      usedIds.add(s.place.id)
      got++
    }
  }

  // 당일 코스 — 유형별 자리(한옥 감성의 고택 한 곳)로 못 들어온 숙소는 이후 보충·교체 후보에서 뺀다.
  // 점수만 깎아 두면 후보가 모자란 지역에서 마지막 보충으로 숙소가 들어왔다. 찜한 곳은 남긴다.
  if (!durProfile.allowLodging) {
    for (let i = scored.length - 1; i >= 0; i--) {
      const p = scored[i].place
      if (LODGING.has(p.category) && !usedIds.has(p.id) && !favoriteIds.has(p.id)) scored.splice(i, 1)
    }
  }

  // 부족분은 점수 순으로 보충 (FR-17 — 찜 부족 시 동일 카테고리·인근 보완)
  for (const s of scored) {
    if (picked.length >= fillTarget) break
    if (!usedIds.has(s.place.id) && !clashes(s.place)) {
      picked.push(s.place)
      usedIds.add(s.place.id)
    }
  }

  if (chosenFest && picked.length < desired && !usedIds.has(chosenFest.id) && !picked.some((p) => p.category === 'festival')) {
    picked.push(chosenFest)
    usedIds.add(chosenFest.id)
  }
  // 예약 슬롯을 축제로 못 채운 경우(이미 축제 포함 등) 일반 후보로 마저 채운다.
  for (const s of scored) {
    if (picked.length >= desired) break
    if (!usedIds.has(s.place.id) && !clashes(s.place)) {
      picked.push(s.place)
      usedIds.add(s.place.id)
    }
  }

  // 2.3) 밤마다 숙소 — 2박 이상이면 모자란 밤만큼 숙소를 더 넣는다(방문지 수는 줄이지 않는다).
  //      후보에 숙소가 더 없으면 있는 만큼만.
  if (durProfile.allowLodging) {
    const nightsCount = daysOf(duration, dateRange) - 1
    let have = picked.filter((p) => LODGING.has(p.category)).length
    // 떨어진 숙소부터 찾고, 없으면 붙어 있는 숙소라도 넣는다(봉화처럼 숙소가 한 마을에 몰린 곳).
    for (const allowClash of [false, true]) {
      for (const s of scored) {
        if (have >= nightsCount) break
        if (!LODGING.has(s.place.category) || usedIds.has(s.place.id) || (!allowClash && clashes(s.place)) || sameSpot(s.place, picked)) continue
        picked.push(s.place)
        usedIds.add(s.place.id)
        have++
      }
    }
  }

  // 2.5) 다중 거점 — 거점 시군마다 최소 1곳 보장. 한 거점의 후보가 점수에서 밀려 통째로 빠지면
  //      제목은 "경주시 · 포항시"인데 6곳이 전부 경주인 코스가 된다.
  if (bases.length > 1) ensureEveryBase(picked, usedIds, scored, bases, new Set(pinned.map((p) => p.id)), Math.max(1, Math.floor(desired / (bases.length + 1))))

  // 3) NN 정렬 — 거점 여러 곳이면 시군구별 클러스터로 묶어 점프 최소화. 이후 2-opt 로 총 이동거리 최소화.
  const nnOrdered = clusteredNearestNeighbor(picked, baseCenter, bases)
  // 거점이 여럿이면 2-opt 를 건너뛴다 — 전체 거리만 보고 순서를 섞으면 시·군 묶음이 풀려 거점 사이를 왔다 갔다 한다
  // (2,000회 측정: 평균 거리는 같고 왕복만 줄었다).
  let ordered = bases.length > 1 ? nnOrdered : twoOptImprove(nnOrdered, baseCenter)

  // 3.5) 동선 위생 — 순서를 잘 짜도 아웃라이어가 뽑혀 있으면 장거리 구간이 남는다.
  ordered = enforceLegLimit(ordered, baseCenter, durProfile.legLimitKm, scored, usedIds, bases, new Set(pinned.map((p) => p.id)))

  // 3.7) 일차 배정 — 숙소는 그날의 마지막, 축제는 열리는 날에. (당일 코스는 그대로)
  let dayOf = planDays(ordered, baseCenter, daysOf(duration, dateRange), dateRange)
  // 옮길 날이 없어 확인된 휴무일에 남은 곳은 뺀다(한 곳뿐인 코스의 첫날 휴무, 갈 수 있는 날이 일정에 없는 경우). 밤 숙소·고정 장소는 둔다.
  for (let guard = ordered.length; dateRange && guard > 0; guard--) {
    const cur = dayOf ?? ordered.map((place) => ({ place, day: 1 }))
    const stuck = cur.find(
      (x, i) =>
        !pinnedIds.has(x.place.id) &&
        x.place.category !== 'festival' &&
        !(LODGING.has(x.place.category) && cur[i + 1] && cur[i + 1].day !== x.day) &&
        closedOn(x.place.restDate, ymdOfDayIso(dateRange.start, x.day)) === true,
    )
    if (!stuck) break
    ordered = ordered.filter((p) => p !== stuck.place)
    dayOf = planDays(ordered, baseCenter, daysOf(duration, dateRange), dateRange)
    const note = notes.find((n) => n.code === 'closedSkipped')
    if (note) note.n = (note.n ?? 0) + 1
    else notes.push({ code: 'closedSkipped', n: 1 })
  }
  if (ordered.length === 0) return { ...emptyCourse({ ...opts, profile: primaryProfile, hiddenMode }), notes }
  // 3.8) 그날 잘 곳이 마지막 방문지에서 15km 넘게 떨어져 있으면, 5km 넘게 가까운 다른 숙소로 바꾼다.
  //      숙소는 동선이 정해지기 전에 점수로 뽑아서, 하루를 감포에서 끝내고 불국사 앞에서 자는 식이 된다.
  if (dayOf) {
    for (let i = 1; i < dayOf.length - 1; i++) {
      const cur = dayOf[i]
      if (!LODGING.has(cur.place.category) || dayOf[i + 1].day === cur.day || pinned.some((p) => p.id === cur.place.id)) continue
      const from = dayOf[i - 1].place.position
      const km = haversineKm(from, cur.place.position)
      if (km <= 15) continue
      const near = scored
        .filter((s) => LODGING.has(s.place.category) && !usedIds.has(s.place.id) && haversineKm(from, s.place.position) <= km - 5 && !sameSpot(s.place, dayOf.map((d) => d.place)))
        .sort((a, b) => haversineKm(from, a.place.position) - haversineKm(from, b.place.position))[0]
      if (!near) continue
      usedIds.add(near.place.id)
      dayOf[i] = { ...cur, place: near.place }
    }
    ordered = dayOf.map((d) => d.place)
  }

  // 첫 구간의 출발점 — 거점이 여럿이면 전체 평균 지점(시·군 사이 허공)이 아니라 처음 들르는 시·군의 중심으로 잡는다.
  const startCenter = (bases.length > 1 && ordered[0]?.sigunguCode !== undefined && baseCenters.get(ordered[0].sigunguCode)) || baseCenter

  // 3.9) 하루 일정량 — 이동 + 체류가 한도(9시간)를 넘는 날은 점수가 가장 낮은 곳부터 뺀다. 숙소·축제·고정 장소는 남긴다.
  const scoreById = new Map(scored.map((x) => [x.place.id, x.score]))
  const plan = dayOf ?? ordered.map((place) => ({ place, day: 1 }))
  let trimmed = 0
  for (;;) {
    const mins = new Map<number, number>()
    plan.forEach((x, i) => {
      const km = round1(haversineKm(i === 0 ? startCenter : plan[i - 1].place.position, x.place.position))
      mins.set(x.day, (mins.get(x.day) ?? 0) + (CATEGORY_STAY_MINUTES[x.place.category] ?? 60) + estimateMinutes(km))
    })
    const over = [...mins].find(([, m]) => m > DAY_BUDGET_MIN)?.[0]
    if (over === undefined) break
    const today = plan.filter((x) => x.day === over)
    const victim = today
      .filter((x) => !LODGING.has(x.place.category) && x.place.category !== 'festival' && !pinnedIds.has(x.place.id))
      .sort((a, b) => (scoreById.get(a.place.id) ?? 0) - (scoreById.get(b.place.id) ?? 0))[0]
    if (!victim || today.length <= 1) break
    plan.splice(plan.indexOf(victim), 1)
    trimmed++
  }
  if (trimmed > 0) notes.push({ code: 'dayTrimmed', n: trimmed })
  ordered = plan.map((x) => x.place)

  // 조건을 넓히거나 줄인 내역 — 결과 화면이 이유를 보여 준다.
  const farthest = Math.max(...ordered.map((p) => haversineKm(baseCenter, p.position)))
  if (bases.length <= 1 && farthest > durProfile.hardCutoffKm) notes.push({ code: 'poolWidened', km: Math.round(farthest) })
  const droppedBases = baseSigungus.filter((sg) => !ordered.some((p) => p.sigunguCode === sg))
  if (droppedBases.length > 0 && droppedBases.length < baseSigungus.length) notes.push({ code: 'baseDropped', codes: droppedBases })
  if (hasFestivalLink && !ordered.some((p) => p.category === 'festival')) notes.push({ code: 'noFestival' })
  const totalDays = daysOf(duration, dateRange)
  if (trimmed === 0 && ordered.length < desired) {
    // 하루 3곳 기준으로 알맞은 일수 — 지금 일수보다 짧을 때만 제안한다.
    const fit = Math.max(1, Math.ceil(ordered.length / 3))
    notes.push({ code: 'fewPlaces', n: ordered.length, target: desired, ...(fit < totalDays ? { days: fit } : {}) })
  }

  const nightLodging = new Set(plan.filter((x, i) => LODGING.has(x.place.category) && plan[i + 1] && plan[i + 1].day !== x.day).map((x) => x.place.id))
  const reasonOf = (p: Place): PickReason =>
    pinnedIds.has(p.id) ? 'pinned'
    : favoriteIds.has(p.id) ? 'favorite'
    : p.category === 'festival' ? 'festival'
    : nightLodging.has(p.id) ? 'lodging'
    : p.name.includes('유네스코') ? 'unesco'
    : popularRank(p, popularKeys) >= 0 ? 'popular'
    : (companionMult[p.category] ?? 1) > 1 ? 'companion'
    : quotaCats.has(p.category) ? 'profile'
    : 'nearby'

  // 4) 거리 계산
  const items: CourseItem[] = ordered.map((p, i) => {
    const prev = i === 0 ? startCenter : ordered[i - 1].position
    const d = haversineKm(prev, p.position)
    return { place: p, order: i + 1, distanceFromPrevKm: round1(d), ...(dayOf ? { day: plan[i].day } : {}), reason: reasonOf(p) }
  })
  // 제목은 실제로 들르는 거점만 — 동선 위생에서 한 거점이 통째로 빠지면 "안동·경주"인데 안동만 도는 코스가 된다.
  const visitedBases = baseSigungus.filter((sg) => ordered.some((p) => p.sigunguCode === sg))
  const totalKm = round1(items.reduce((a, it) => a + it.distanceFromPrevKm, 0))

  return {
    id: `course-${Date.now()}`,
    title: title ?? buildAutoTitle(visitedBases.length > 0 ? visitedBases : baseSigungus, primaryProfile, lang),
    baseSigungus,
    baseCenter: startCenter,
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
    basis: { profiles: activeProfiles.length > 0 ? activeProfiles : [primaryProfile], companions },
    ...(notes.length > 0 ? { notes } : {}),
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
    const queue = [...seq]
    const chunks: Place[][] = []
    let left = route.length
    const nightsWithBed = Math.min(days - 1, lodgings.length)
    for (let d = 0; d < days; d++) {
      const size = Math.ceil(left / (days - d))
      const sleepHere = d < nightsWithBed
      let take = d === days - 1 ? queue.length : size - (sleepHere ? 1 : 0)
      // 같은 시·군의 마지막 한 곳이 다음 날로 넘어가면 그날 다른 시·군을 돌다 되돌아온다 — 하루에 한 곳 더 넣어 묶음을 끝낸다.
      const sg = (i: number) => queue[i]?.sigunguCode
      // 단, 남은 날마다 한 곳씩은 남아야 한다 — 더 넣다가 뒤쪽 날이 비어 4박 일정이 4일로 줄었다.
      if (d < days - 1 && take >= 1 && queue.length - take - 1 >= days - d - 1 && queue.length - take >= 2 && sg(take) === sg(take - 1) && sg(take + 1) !== sg(take)) take++
      const chunk = queue.splice(0, take)
      left -= chunk.length + (sleepHere ? 1 : 0)
      chunks.push(chunk)
    }
    // 숙소를 밤에 배정 — 그날 방문지에서 가장 가까운 숙소가 되도록 전체 조합 중 합이 가장 짧은 것(밤은 최대 6).
    // 하루씩 가까운 것부터 고르면 뒤쪽 밤에 먼 숙소만 남는다.
    const gap = (d: number, l: Place) => Math.min(...(chunks[d].length ? chunks[d] : [{ position: origin }]).map((p) => haversineKm(p.position, l.position)))
    let best: Place[] = []
    let bestSum = Infinity
    const assign = (done: Place[], todo: Place[], sum: number) => {
      if (sum >= bestSum) return
      if (done.length === nightsWithBed) {
        bestSum = sum
        best = done
        return
      }
      todo.forEach((l, i) => assign([...done, l], [...todo.slice(0, i), ...todo.slice(i + 1)], sum + gap(done.length, l)))
    }
    assign([], lodgings, 0)
    best.forEach((l, d) => chunks[d].push(l))
    return chunks
  }
  // 동선은 어느 쪽 끝에서 출발해도 되므로, 숙소를 끼웠을 때 더 짧은 방향을 고른다.
  const fwd = build(rest)
  const rev = build([...rest].reverse())
  const chunks = pathLength(fwd.flat(), origin) <= pathLength(rev.flat(), origin) ? fwd : rev

  // 그날 갈 수 있는가 — 축제는 행사 기간 안, 그 밖의 장소는 확인된 휴무일이 아닐 것. 날짜 없는 코스는 늘 가능.
  const openOn = (p: Place, d: number) => {
    if (!range) return true
    const ymd = ymdOfDayIso(range.start, d + 1)
    const f = p as Festival
    if (p.category === 'festival' && f.eventStartDate) return f.eventStartDate <= ymd && ymd <= f.eventEndDate
    return closedOn(p.restDate, ymd) !== true
  }
  if (range) {
    for (let d = 0; d < days; d++) {
      for (const p of [...chunks[d]]) {
        const f = p
        // 밤 숙소는 옮기지 않는다(그날 잘 곳이 사라진다).
        if (lodgings.includes(p) || openOn(f, d)) continue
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
  // 빈 날 채우기 — 휴무·축제 때문에 옮기다 하루가 비면 뒤의 날들이 한 칸씩 당겨져 날짜가 어긋난다(옮긴 곳이 다시 휴무일에 놓였다).
  // 가장 많이 담긴 날에서 그날 문 여는 곳 하나를 가져온다. 한 곳뿐인 날에서 가져오면 그날이 비므로 다시 돌며 채운다
  // (한 번 옮긴 곳은 다시 옮기지 않아 끝난다). 가져올 곳이 없으면 비워 둔다.
  const refilled = new Set<Place>()
  for (let guard = 0; guard < days * 2; guard++) {
    const d = chunks.findIndex((c) => c.length === 0)
    if (d < 0) break
    const donor = chunks
      .flatMap((c) => c.filter((p) => !lodgings.includes(p) && !refilled.has(p) && openOn(p, d)).map((p) => ({ c, p })))
      .sort((x, y) => y.c.length - x.c.length)[0]
    if (!donor) break
    donor.c.splice(donor.c.indexOf(donor.p), 1)
    chunks[d].push(donor.p)
    refilled.add(donor.p)
  }
  // 날마다 방문 순서를 다시 고른다 — 전날 마지막(숙소)에서 출발해 오늘 숙소로 끝나는 가장 짧은 순서.
  // 숙소를 끼워 넣으면 전체 동선 기준으로 짠 순서가 그날 기준으로는 돌아가는 길이 된다.
  const arrange = (cs: Place[][]): { days: Place[][]; len: number } => {
    let prev = origin
    let len = 0
    const out: Place[][] = []
    for (const c0 of cs) {
      const c = c0.slice()
      const last = c[c.length - 1]
      const tail = last && lodgings.includes(last) ? c.pop() : undefined
      let best = c
      let bestLen = pathLength(tail ? [...c, tail] : c, prev)
      // ponytail: 전수 탐색 — 하루 7곳(5,040가지)까지만. 그보다 많으면 기존 순서 유지.
      if (c.length > 1 && c.length <= 7) {
        const walk = (done: Place[], todo: Place[]) => {
          if (todo.length === 0) {
            const l = pathLength(tail ? [...done, tail] : done, prev)
            if (l < bestLen) {
              bestLen = l
              best = done.slice()
            }
            return
          }
          todo.forEach((p, i) => walk([...done, p], [...todo.slice(0, i), ...todo.slice(i + 1)]))
        }
        walk([], c)
      }
      const day = tail ? [...best, tail] : best
      out.push(day)
      len += bestLen
      prev = day[day.length - 1]?.position ?? prev
    }
    return { days: out, len }
  }
  let cur = arrange(chunks)
  // 날짜 사이 옮기기 — 개수로만 자르면 둘째 날 지나친 곳 바로 옆을 셋째 날 다시 찾아간다(안동+경주: 도산서원을 위해 34km 되돌아감).
  // 한 곳을 다른 날로 옮겨 전체 이동이 5km 넘게 줄고, 받는 날이 하루 한도·개수 상한 안이면 옮긴다. 숙소·축제는 그대로.
  // (몇 km 아끼자고 옮기면 날짜별 개수만 기운다.) 보내는 날에는 2곳 이상 남긴다 — 귀갓길인 마지막 날만 1곳까지.
  const cap = Math.ceil(route.length / days) + 1
  const fits = (ds: Place[][], d: number) => {
    let prev = d === 0 ? origin : (ds[d - 1][ds[d - 1].length - 1]?.position ?? origin)
    let min = 0
    for (const p of ds[d]) {
      min += (CATEGORY_STAY_MINUTES[p.category] ?? 60) + estimateMinutes(haversineKm(prev, p.position))
      prev = p.position
    }
    return min <= DAY_BUDGET_MIN
  }
  search: for (let pass = 0; pass < 8; pass++) {
    for (let a = 0; a < cur.days.length; a++) {
      for (const p of cur.days[a]) {
        if (lodgings.includes(p) || p.category === 'festival' || cur.days[a].length <= (a === cur.days.length - 1 ? 1 : 2)) continue
        for (let b = 0; b < cur.days.length; b++) {
          if (b === a || cur.days[b].length >= cap || !openOn(p, b)) continue
          const next = arrange(cur.days.map((d, i) => (i === a ? d.filter((x) => x !== p) : i === b ? [p, ...d] : d)))
          if (next.len < cur.len - 5 && fits(next.days, b)) {
            cur = next
            continue search
          }
        }
      }
    }
    break
  }
  chunks.splice(0, chunks.length, ...cur.days)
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
 * 휴무일 피하기 — 운영 정보를 불러온 뒤, 확인된 휴무일에 놓인 방문지를 쉬지 않는 가장 가까운 날로 옮긴다.
 * 옮길 날이 없으면(당일 코스·기간 내내 휴무) 그대로 두고 stuck 으로 센다 — 화면이 경고를 띄운다.
 */
export function avoidClosedDays(c: Course): { course: Course; moved: number; stuck: number } {
  if (!c.dateRange) return { course: c, moved: 0, stuck: 0 }
  const start = c.dateRange.start
  const days = splitIntoDays(c).map((d) => [...d.items])
  const closed = (it: CourseItem, d: number) => closedOn(it.place.restDate, ymdOfDayIso(start, d + 1)) === true
  const isNightBed = (d: number, it: CourseItem) => d < days.length - 1 && days[d][days[d].length - 1] === it && LODGING.has(it.place.category)
  let moved = 0
  let stuck = 0
  for (let d = 0; d < days.length; d++) {
    for (const it of [...days[d]]) {
      if (!closed(it, d) || isNightBed(d, it)) continue
      const target = days.map((_, x) => x).filter((x) => !closed(it, x)).sort((a, b) => Math.abs(a - d) - Math.abs(b - d))[0]
      if (target === undefined || days[d].length <= 1) {
        stuck++
        continue
      }
      days[d].splice(days[d].indexOf(it), 1)
      const dest = days[target]
      const last = dest[dest.length - 1]
      dest.splice(last && isNightBed(target, last) ? dest.length - 1 : dest.length, 0, it)
      moved++
    }
  }
  if (moved === 0) return { course: c, moved, stuck }
  return { course: recomputeCourse({ ...c, items: days.flatMap((its, i) => its.map((it) => ({ ...it, day: i + 1 }))) }), moved, stuck }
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
 * 협업 3-way 병합 — 내가 고치는 사이 다른 사람이 먼저 서버에 썼을 때, 내 변경분만 그 위에 다시 얹는다.
 *   base   마지막으로 서버와 같았던 코스      mine   내가 고친 코스      remote   서버의 최신 코스
 * 내 변경분 = base 대비 mine 의 차이(추가·삭제·투표·제목·순서). 나머지는 전부 remote 를 따른다.
 * 예전엔 두 코스를 합집합으로 합쳤는데, 그러면 상대가 지운 장소가 내 쪽에 남아 있다가 되살아났다.
 */
export function rebaseCourse(base: Course, mine: Course, remote: Course): Course {
  const ids = (c: Course) => c.items.map((it) => it.place.id)
  const baseIds = new Set(ids(base))
  const mineById = new Map(mine.items.map((it) => [it.place.id, it] as const))
  const baseById = new Map(base.items.map((it) => [it.place.id, it] as const))
  const removedByMe = new Set([...baseIds].filter((id) => !mineById.has(id)))

  // 상대 기준 목록에서 내가 지운 것을 빼고, 투표는 내 변경분(켠 것·끈 것)만 반영한다.
  const kept: CourseItem[] = remote.items
    .filter((it) => !removedByMe.has(it.place.id))
    .map((it) => {
      const m = mineById.get(it.place.id)
      if (!m) return it
      const before = new Set(baseById.get(it.place.id)?.votes ?? [])
      const after = new Set(m.votes ?? [])
      const votes = new Set(it.votes ?? [])
      for (const v of after) if (!before.has(v)) votes.add(v)
      for (const v of before) if (!after.has(v)) votes.delete(v)
      return { ...it, votes: votes.size > 0 ? [...votes] : undefined }
    })
  const keptIds = new Set(kept.map((it) => it.place.id))
  const addedByMe = mine.items.filter((it) => !baseIds.has(it.place.id) && !keptIds.has(it.place.id))
  let items = [...kept, ...addedByMe]

  // 순서 — 내가 순서를 바꿨을 때만 내 순서를 따른다(둘 다 가진 장소 기준). 상대만 가진 장소는 뒤에 붙는다.
  const common = (c: Course) => ids(c).filter((id) => baseIds.has(id) && mineById.has(id))
  if (common(mine).join() !== common(base).join()) {
    const rank = new Map(ids(mine).map((id, i) => [id, i] as const))
    const dayOf = (it: CourseItem) => mineById.get(it.place.id)?.day ?? it.day
    items = items
      .map((it) => ({ ...it, ...(dayOf(it) != null ? { day: dayOf(it) } : {}) }))
      .sort((a, b) => (rank.get(a.place.id) ?? Infinity) - (rank.get(b.place.id) ?? Infinity))
  }

  const companionsByContributor = { ...(remote.companionsByContributor ?? {}), ...(mine.companionsByContributor ?? {}) }
  return recomputeCourse({
    ...remote,
    title: mine.title !== base.title ? mine.title : remote.title,
    items,
    contributors: mergeContributors(mine.contributors, remote.contributors),
    companionsByContributor: Object.keys(companionsByContributor).length > 0 ? companionsByContributor : undefined,
  })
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
  } else {
    // 반경 안에서도 가까운 쪽을 조금 더 — 점수가 같은 서원·시장 중 외곽 것이 무작위로 뽑혀 30~40km 구간이 생겼다.
    score *= 1 - 0.3 * (distKm / durProfile.radiusKm)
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
    // 당일이어도 한 곳은 한옥 — 묵지 않고 둘러보는 고택이다. 0으로 두면 '한옥 감성' 코스에 한옥이 하나도 없었다.
    base.hanok = 1
    base.seowon = 2
  }
  if (profile === 'experience_focus') {
    base.experience = 2
  }
  if (profile === 'known_gb') {
    // 대표 코스 — 서원·사찰·시장(+숙소)만 자리를 잡고, 남는 자리는 유형을 가리지 않고 점수(인지도) 순으로 채운다.
    // 남는 자리를 관광지 quota 로 두면 당일(4곳)엔 관광지가 0칸이라 첨성대·동궁과 월지가 한 번도 안 나왔다.
    base.experience = 0
    return base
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
  if (sum + slotsForFest < total && !profiles.includes('known_gb')) {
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
  /** 빼면 안 되는 장소(운영자 고정) */
  keepIds: Set<string>,
): Place[] {
  if (ordered.length === 0) return ordered
  let current = [...ordered]
  const multi = baseSigungus.length > 1
  // 거점이 여럿이면 2-opt 를 건너뛴다(시·군 묶음이 풀려 왕복이 생긴다).
  const reorder = (ps: Place[]) => {
    const nn = clusteredNearestNeighbor(ps, origin, baseSigungus)
    return multi ? nn : twoOptImprove(nn, origin)
  }
  const isBase = (p: Place) => p.sigunguCode !== undefined && baseSigungus.includes(p.sigunguCode)
  const minCount = Math.max(3, ordered.length - 2)
  let guard = 0
  while (guard++ < 6) {
    let worstIdx = -1
    let worstLeg = legLimitKm
    let prev = origin
    for (let i = 0; i < current.length; i++) {
      const d = haversineKm(prev, current[i].position)
      // 고른 시·군 사이를 건너가는 구간은 어쩔 수 없는 이동이다 — 상한으로 걸러내면 한쪽 시·군이 통째로 빠진다.
      // 첫 구간도 뺀다: 거점이 여럿일 때 출발점은 후보 평균이라 실제 위치가 아니다.
      // 다만 상한의 2배까지만 — 당일에 100km 떨어진 두 도시, 1박에 울릉+내륙은 하루가 12시간을 넘는다.
      const transfer = multi && d <= legLimitKm * 2 && current[i].sigunguCode !== ULLEUNG && current[i - 1]?.sigunguCode !== ULLEUNG && (i === 0 || (isBase(current[i]) && isBase(current[i - 1]) && current[i].sigunguCode !== current[i - 1].sigunguCode))
      if (!transfer && d > worstLeg) {
        worstLeg = d
        worstIdx = i
      }
      prev = current[i].position
    }
    if (worstIdx === -1) break

    // 아웃라이어 = 구간 양 끝(첫 구간이면 첫 장소만) 중 무게중심에서 먼 쪽
    const endpoints = (worstIdx === 0 ? [0] : [worstIdx - 1, worstIdx]).filter((i) => !keepIds.has(current[i].id))
    if (endpoints.length === 0) break // 양 끝이 모두 고정 장소 — 그대로 둔다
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
      current = reorder([...kept, replacement.place])
    } else if (kept.length >= minCount) {
      // 대체 없으면 제거
      current = reorder(kept)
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
