import axios from 'axios'
import { cachedFetch } from '@/lib/cache'
import { findSigungu, GB_LDONG_AREA_CD } from '@/constants/sigungu'
import type { Lang } from '@/types/domain'
import {
  aggregateVisits,
  comparisonYms,
  hasVisitorBoost,
  setVisitorBoost,
  withComparisons,
  type RegionVisit,
} from '@/lib/visitorIndex'

// 호환 — 다른 모듈이 여기서 import 하던 타입 (정의는 lib/visitorIndex.ts).
export type { RegionVisit }

/**
 * 관광 빅데이터 OpenAPI 클라이언트 — ① 관광지 연관 추천(TarRlteTarService1)
 * ② 관광 데이터랩 시군구 방문자 통계(DataLabService).
 *
 * 미신청 상태에서는 게이트웨이가 평문 "Unexpected errors"/"Forbidden" 을 반환하므로
 * `not-subscribed` 로 분류해 UI 안내로 넘긴다 — 가짜 데이터로 채우지 않는다.
 * 프록시는 TourAPI 와 공용(/api/tour/<service>/<op>)이라 serviceKey 주입도 동일하다.
 */

const PROXY_BASE = (import.meta.env.VITE_TOUR_PROXY_BASE as string | undefined) || '/api/tour'

// DataLab 전국 일자별 응답은 ~1MB·7~9초가 걸린다 — 9s 로는 첫 로드에서 무작위 타임아웃.
const client = axios.create({ timeout: 20000, headers: { Accept: 'application/json' } })

/** 빅데이터 호출 결과 상태 — UI 가 빈/미구독/에러를 구분해 안내하도록. */
export type BigDataStatus = 'ok' | 'empty' | 'not-subscribed' | 'error'

export interface BigDataResult<T> {
  items: T[]
  status: BigDataStatus
  /** 실제 데이터가 존재한 기준 연월(YYYYMM) — UI 출처 표기용. */
  baseYm?: string
}

/** 법정동 시군구 코드는 constants/sigungu.ts 의 ldong 필드가 단일 출처 — 서버(api/)와 공유한다. */
const ldongsOf = (sigunguCode: number): string[] => findSigungu(sigunguCode)?.ldong ?? []

// ─── 응답 파싱 공통 ──────────────────────────────────────────────────────────

interface RawResponse {
  response?: {
    header?: { resultCode?: string; resultMsg?: string }
    body?: {
      items?: { item?: Record<string, string>[] | Record<string, string> } | string
      totalCount?: number
    }
  }
}

function pickItems(res: RawResponse): Record<string, string>[] {
  const items = res?.response?.body?.items
  if (!items || typeof items === 'string') return []
  const v = items.item
  if (!v) return []
  return Array.isArray(v) ? v : [v]
}

/**
 * 한 번의 빅데이터 호출. 평문 응답("Unexpected errors"/"Forbidden")과 resultCode 에러를 분류한다.
 * @returns items 와 status. status !== 'ok' 이면 items 는 빈 배열.
 */
async function callBigData(
  service: string,
  op: string,
  params: Record<string, string | number | undefined>,
): Promise<{ items: Record<string, string>[]; status: BigDataStatus }> {
  const url = `${PROXY_BASE}/${service}/${op}`
  const search = new URLSearchParams({ MobileOS: 'ETC', MobileApp: 'Shimmaru', _type: 'json' })
  if (!('numOfRows' in params)) search.set('numOfRows', '25')
  if (!('pageNo' in params)) search.set('pageNo', '1')
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') search.set(k, String(v))
  }
  try {
    // validateStatus 필수 — 미구독 서비스는 게이트웨이가 4xx/5xx 평문으로 응답하는데,
    // axios 기본값(2xx만 통과)이면 곧장 throw 되어 아래 평문 분류가 죽은 코드가 된다.
    const { data, status: httpStatus } = await client.get<RawResponse | string>(
      `${url}?${search.toString()}`,
      { validateStatus: () => true },
    )
    // 평문 응답 = 게이트웨이 거부. 활용신청 누락이 대부분.
    if (typeof data === 'string') {
      const s = data.toLowerCase()
      if (
        s.includes('forbidden') ||
        s.includes('unexpected') ||
        s.includes('service key') ||
        s.includes('not registered') ||
        httpStatus === 401 ||
        httpStatus === 403 ||
        httpStatus === 500
      ) {
        return { items: [], status: 'not-subscribed' }
      }
      return { items: [], status: 'error' }
    }
    // JSON 본문인데 4xx/5xx — 라우팅/게이트웨이 오류. 401/403 은 미신청으로 분류.
    if (httpStatus >= 400) {
      return { items: [], status: httpStatus === 401 || httpStatus === 403 ? 'not-subscribed' : 'error' }
    }
    const code = data?.response?.header?.resultCode
    if (code && code !== '0000') {
      // 30/20/10 = 키 미등록·미신청 계열
      if (['30', '20', '10'].includes(code)) return { items: [], status: 'not-subscribed' }
      return { items: [], status: 'error' }
    }
    return { items: pickItems(data), status: 'ok' }
  } catch {
    return { items: [], status: 'error' }
  }
}

/**
 * 빅데이터 통계는 3~4개월 지연 공개된다. 최신 가용 baseYm 을 모르므로
 * (오늘 - lagMonths) 부터 과거로 한 달씩 내려가며 데이터가 잡히는 첫 달을 사용한다.
 */
function recentBaseYms(count = 6, lagMonths = 3): string[] {
  const out: string[] = []
  const d = new Date()
  d.setDate(1)
  d.setMonth(d.getMonth() - lagMonths)
  for (let i = 0; i < count; i++) {
    out.push(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`)
    d.setMonth(d.getMonth() - 1)
  }
  return out
}

// ─── ① 관광지 연관 추천 (TarRlteTarService1) ─────────────────────────────────

export interface RelatedSpot {
  /** 연관 관광지명 */
  name: string
  /** 연관 순위 (1 = 가장 함께 많이 찾음) */
  rank: number
  /** 대분류 카테고리명 (예: 자연, 역사관광, 음식 등) */
  categoryName?: string
  /** 중분류 */
  subCategoryName?: string
  /** 시군구명 */
  signguName?: string
  /** 시도명 */
  regionName?: string
}

function mapRelated(it: Record<string, string>): RelatedSpot {
  return {
    name: it.rlteTatsNm ?? '',
    rank: Number(it.rlteRank ?? it.rank ?? 0),
    categoryName: it.rlteCtgryLclsNm || undefined,
    subCategoryName: it.rlteCtgryMclsNm || undefined,
    signguName: it.rlteSignguNm || undefined,
    regionName: it.rlteRegnNm || undefined,
  }
}

function dedupeRanked(spots: RelatedSpot[], excludeName?: string): RelatedSpot[] {
  const seen = new Set<string>()
  const out: RelatedSpot[] = []
  const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase()
  const exclude = excludeName ? norm(excludeName) : undefined
  for (const s of spots.sort((a, b) => a.rank - b.rank)) {
    if (!s.name) continue
    const k = norm(s.name)
    if (k === exclude || seen.has(k)) continue
    seen.add(k)
    out.push(s)
  }
  return out
}

/**
 * 여러 기준 관광지의 연관 목록에 자주 등장하는 순으로 — 응답은 기준 관광지(가나다순)마다 연관 50행이라,
 * 순위만 보고 앞에서 자르면 첫 기준 관광지 주변만 남는다(경주가 감포항 주변 해안으로만 채워졌다).
 */
function rankByFrequency(spots: RelatedSpot[]): RelatedSpot[] {
  const count = new Map<string, number>()
  for (const s of spots) count.set(normName(s.name), (count.get(normName(s.name)) ?? 0) + 1)
  // dedupeRanked 가 순위순으로 정렬해 두므로, 안정 정렬로 등장 횟수가 같으면 순위가 앞선다.
  return dedupeRanked(spots).sort((x, y) => count.get(normName(y.name))! - count.get(normName(x.name))!)
}

/** 공백 제거 + 소문자 — 기준 관광지명 매칭용. */
function normName(s: string): string {
  return s.replace(/\s+/g, '').toLowerCase()
}

/**
 * 관광지명 기반 "함께 찾은 곳" — 해당 시군 응답에서 기준명(tAtsNm)이 keyword 와 맞는 행의
 * 연관 관광지를 쓰고, 매칭이 없으면 그 시군 상위 연관 관광지로 폴백한다.
 * searchKeyword1 은 기준명 정확매칭+signguCd 를 요구해 빈 응답이 잦아 areaBasedList1 로 대체했다.
 */
export async function fetchRelatedByKeyword(
  keyword: string,
  lang: Lang,
  limit = 8,
  sigunguCode?: number,
): Promise<BigDataResult<RelatedSpot>> {
  const kw = keyword.trim()
  if (!kw || !sigunguCode) return { items: [], status: 'empty' }
  const ldongs = ldongsOf(sigunguCode)
  if (ldongs.length === 0) return { items: [], status: 'empty' }
  const cacheKey = `bigdata:rlte:kw:${lang}:${sigunguCode}:${kw}:n${limit}`
  return cachedFetch(
    cacheKey,
    async () => {
      let lastStatus: BigDataStatus = 'empty'
      for (const baseYm of recentBaseYms()) {
        const perCode = await Promise.all(
          ldongs.map((signguCd) =>
            callBigData('TarRlteTarService1', 'areaBasedList1', {
              baseYm,
              areaCd: GB_LDONG_AREA_CD,
              signguCd,
              numOfRows: 1000,
            }),
          ),
        )
        if (perCode.some((r) => r.status === 'not-subscribed')) {
          return { items: [], status: 'not-subscribed' as BigDataStatus }
        }
        const rows = perCode.flatMap((r) => r.items)
        lastStatus = perCode[0]?.status ?? 'empty'
        if (rows.length > 0) {
          const target = normName(kw)
          const matched = rows.filter((r) => {
            const base = normName(r.tAtsNm ?? '')
            return base.length > 0 && (base === target || base.includes(target) || target.includes(base))
          })
          const pool = matched.length > 0 ? matched : rows
          const spots = dedupeRanked(pool.map(mapRelated), kw).slice(0, limit)
          return { items: spots, status: spots.length ? 'ok' : 'empty', baseYm }
        }
      }
      return { items: [], status: lastStatus }
    },
    undefined,
    (r) => r.status === 'ok',
  )
}

/**
 * 지역(법정동 시군구) 기반 연관 추천 — 해당 시군에서 빅데이터가 주목한 관광지.
 */
export async function fetchRelatedByArea(
  sigunguCode: number,
  lang: Lang,
  limit = 10,
): Promise<BigDataResult<RelatedSpot>> {
  const ldongs = ldongsOf(sigunguCode)
  if (ldongs.length === 0) return { items: [], status: 'empty' }
  const cacheKey = `bigdata:rlte:area:v2:${lang}:${sigunguCode}:n${limit}`
  return cachedFetch(
    cacheKey,
    async () => {
      let lastStatus: BigDataStatus = 'empty'
      for (const baseYm of recentBaseYms()) {
        const perCode = await Promise.all(
          ldongs.map((signguCd) =>
            callBigData('TarRlteTarService1', 'areaBasedList1', {
              baseYm,
              areaCd: GB_LDONG_AREA_CD,
              signguCd,
              // ponytail: 첫 1,000행(기준 관광지 20~30곳)만 본다. 경주는 전체 약 2,000행 — 순위가 흔들리면 2쪽까지.
              numOfRows: 1000,
            }),
          ),
        )
        if (perCode.some((r) => r.status === 'not-subscribed')) {
          return { items: [], status: 'not-subscribed' as BigDataStatus }
        }
        const merged = perCode.flatMap((r) => r.items)
        lastStatus = perCode[0]?.status ?? 'empty'
        if (merged.length > 0) {
          const spots = rankByFrequency(merged.map(mapRelated)).slice(0, limit)
          return { items: spots, status: spots.length ? 'ok' : 'empty', baseYm }
        }
      }
      return { items: [], status: lastStatus }
    },
    undefined,
    (r) => r.status === 'ok',
  )
}

// ─── ② 관광 데이터랩 — 시군구 방문자 통계 (DataLabService) ───────────────────


interface VisitsEndpoint {
  items?: RegionVisit[]
  baseYm?: string
  syncedAt?: string
}

/**
 * 서버에 적재된 통계(api/sync-visits.ts → region_visits)를 받는다.
 * 데이터랩 원본은 지역 필터가 없어 전국 일자별 전체 약 1MB·7~9초인데, 여기선 수 KB 로 끝난다.
 */
async function fetchVisitsFromServer(): Promise<BigDataResult<RegionVisit> | null> {
  try {
    const { data, status } = await client.get<VisitsEndpoint>('/api/visits', { validateStatus: () => true })
    if (status !== 200 || !data || !Array.isArray(data.items) || data.items.length === 0) return null
    return { items: data.items, status: 'ok', baseYm: data.baseYm }
  } catch {
    return null
  }
}

/**
 * 데이터랩을 직접 호출 — 적재가 아직 한 번도 안 돌았을 때만 쓰는 경로.
 * API 가 signguCd/areaCd 필터를 받지 않아 전국을 한 번에 받고 클라에서 경북만 거른다.
 * 인구에 비례해 쏠리는 현지인(touDivCd=1)은 빼야 관광 신호에 가깝다.
 */
async function fetchVisitsFromDataLab(): Promise<BigDataResult<RegionVisit>> {
  let lastStatus: BigDataStatus = 'empty'
  for (const baseYm of recentBaseYms(8, 2)) {
    // 월 2주차(08~14) 한 주 — 월초/월말 경계와 주말 편중을 줄인 대표 주간.
    const { items, status } = await callBigData('DataLabService', 'locgoRegnVisitrDDList', {
      startYmd: `${baseYm}08`,
      endYmd: `${baseYm}14`,
      numOfRows: 10000,
    })
    lastStatus = status
    if (status === 'not-subscribed') return { items: [], status }
    if (status !== 'ok' || items.length === 0) continue

    const result = aggregateVisits(items)
    if (result.length > 0) return { items: result, status: 'ok', baseYm }
  }
  return { items: [], status: lastStatus }
}

/** 경북 시군별 "외부 방문객(외지인+외국인)" 랭킹 — 적재본 우선, 없으면 데이터랩 직접. */
export async function fetchGyeongbukVisitors(): Promise<BigDataResult<RegionVisit>> {
  const cacheKey = `bigdata:datalab:gb-visitors:v4`
  return cachedFetch(
    cacheKey,
    async () => (await fetchVisitsFromServer()) ?? fetchVisitsFromDataLab(),
    undefined,
    (r) => r.status === 'ok',
  )
}

/** 대표 주간(08~14) 한 달치 집계 — 비교용. 못 받으면 undefined. */
async function fetchWeekOf(ym: string): Promise<RegionVisit[] | undefined> {
  const { items, status } = await callBigData('DataLabService', 'locgoRegnVisitrDDList', {
    startYmd: `${ym}08`,
    endYmd: `${ym}14`,
    numOfRows: 10000,
  })
  const out = status === 'ok' ? aggregateVisits(items) : []
  return out.length > 0 ? out : undefined
}

/**
 * 지난달·작년 같은 달 수치를 붙인다 — 적재본에 이미 들어 있으면 부를 필요가 없다(직접 호출 경로 전용).
 * 두 달을 더 받아야 해서(각 약 1MB) 첫 화면을 막지 않도록 호출부가 따로, 나중에 부른다.
 */
export async function fetchVisitComparisons(visits: RegionVisit[], baseYm: string): Promise<RegionVisit[]> {
  const { prev, lastYear } = comparisonYms(baseYm)
  const r = await cachedFetch(
    `bigdata:datalab:gb-compare:${prev}:${lastYear}`,
    async () => {
      const [p, l] = await Promise.all([fetchWeekOf(prev), fetchWeekOf(lastYear)])
      return { prev: p, lastYear: l }
    },
    undefined,
    (x) => !!(x.prev && x.lastYear),
  )
  return withComparisons(visits, r.prev, r.lastYear)
}

/* ─────────────────────────── 한적함 보너스 로더 ─────────────────────────── */

let visitorLoading: Promise<void> | null = null

/**
 * DataLab 방문자 데이터를 1회 로드해 lib/visitorIndex 모듈 캐시에 반영. 중복 호출은 동일 Promise 를 공유.
 * (visitorIndex.ts 는 순수 상태 모듈로 서버 코스 엔진과 공유하므로, axios 를 쓰는 로더는 여기 둔다.)
 */
export function loadVisitorBoost(): Promise<void> {
  if (hasVisitorBoost()) return Promise.resolve()
  if (visitorLoading) return visitorLoading
  visitorLoading = fetchGyeongbukVisitors()
    .then((res) => {
      if (res.status === 'ok' && res.items.length >= 2) setVisitorBoost(res.items, res.baseYm)
    })
    .catch(() => {
      /* 미적재·미구독·네트워크 실패 — 보너스 없이(모든 시군 동일하게) 동작한다 */
    })
    .finally(() => {
      visitorLoading = null
    })
  return visitorLoading
}
