import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Trans, useTranslation } from 'react-i18next'
import clsx from 'clsx'
import RelatedSpots from '@/components/RelatedSpots'
import type { RegionVisit } from '@/api/bigdata'
import { searchFestivals, countPlaces } from '@/api/tour'
import { fetchTemples } from '@/api/templestay'
import { fetchRainChance, type WeatherHint } from '@/api/weather'
import { SIGUNGUS, findSigungu } from '@/constants/sigungu'
import { CATEGORY_MAP } from '@/constants/categories'
import { useContent } from '@/stores/content'
import { josa } from '@/lib/josa'
import {
  upcomingWeekend,
  overlapsWeekend,
  busyLevel,
  toYmd,
  pickQuietRegions,
  busiestRegions,
  quietRankOf,
  alternativesFor,
  pickBestCategory,
  tasteRanking,
  courseUrl,
  TASTE_PROFILE,
  ULLEUNG_CODE,
  SURGE_MIN,
  weekendRatio,
  weekendSurge,
  foreignShare,
  topForeign,
  changePct,
} from '@/lib/nowGyeongbuk'
import type { CategoryId, Festival, Lang } from '@/types/domain'

/**
 * "지금 경북" — 인사이트 화면 상단의 판단 블록 3개.
 *   Q1 이번 주말 어디 가면 안 붐빌까 · Q2 가려던 곳이 붐비면 대신 어디로 · Q3 내 취향이면 어디가 맞을까
 * 방문자 통계(부모가 전달) + 축제 기간 + 강수확률 + 카테고리별 장소 수를 lib/nowGyeongbuk 의 순수 함수로 합친다.
 * 새 API 없음 — 모두 다른 화면이 이미 쓰는 호출(24h 캐시).
 */

type TasteKey = keyof typeof TASTE_PROFILE
const TASTES: TasteKey[] = ['hanok', 'seowon', 'templestay', 'festival']
/** Q2 "결"을 정할 때 보는 카테고리 — 템플스테이는 경북 전체 20곳으로 얇아 제외. */
const CHARACTER_CATS: CategoryId[] = ['hanok', 'seowon', 'temple']
/** 주말 날씨를 확인하는 한적 후보 수 — 추천 3곳은 이 안에서만 나온다. */
const RAIN_POOL = 12
/** 이 강수확률(%) 이상이면 비 예보로 본다 — lib 의 pickQuietRegions 기본값과 같다. */
const RAIN_MAX = 60

/**
 * 동시 호출 제한 실행기 — 시·군 22곳 × 카테고리 건수 조회를 한 번에 쏘면 TourAPI 프록시가 500 을 돌려준다.
 * 5개씩 순차로 흘리고, undefined(실패)는 한 번 더 시도한다.
 */
async function runPool<T, R>(items: T[], worker: (x: T) => Promise<R>, size = 5): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let i = 0
  const lane = async () => {
    while (i < items.length) {
      const idx = i++
      out[idx] = await worker(items[idx])
    }
  }
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, lane))
  return out
}
async function countWithRetry(p: { lang: Lang; sigunguCode: number; category: CategoryId }): Promise<number | undefined> {
  const n = await countPlaces(p)
  if (n !== undefined) return n
  await new Promise((r) => setTimeout(r, 400))
  return countPlaces(p)
}

interface Props {
  visits: RegionVisit[]
  /** 방문자 통계의 기준 연월(YYYYMM) — 출처 표기용 */
  lang: Lang
  /** 지표 포맷 — "주간 방문 30만" */
  fmtMetric: (v: number) => string
  /** 라벨 없이 값만 (칩·표) */
  fmtMetricShort: (v: number) => string
  /** 문장 안에서 지표를 부르는 이름 — "방문자" */
  metricName: string
}

export default function NowGyeongbuk({
  visits,
  lang,
  fmtMetric,
  fmtMetricShort,
  metricName,
}: Props) {
  const { t } = useTranslation()
  const curated = useContent((s) => s.curated)
  const weekend = useMemo(() => upcomingWeekend(), [])
  const name = (code: number) => findSigungu(code)?.[lang] ?? String(code)
  const catLabel = (c: CategoryId) => CATEGORY_MAP[c].label[lang]
  const signed = (p: number) => `${p > 0 ? '+' : ''}${p}%`
  /** 작년 비교의 달 이름 — 통계는 두 달 늦게 나오므로, 지금과 같은 달의 작년 값으로 계절을 맞춘다. */
  const monthName = useMemo(
    () => new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : lang, { month: 'long' }).format(new Date()),
    [lang],
  )
  const surge = useMemo(() => weekendSurge(visits), [visits])
  const foreignTop = useMemo(() => topForeign(visits), [visits])

  // ── 축제(주말 겹침) ──
  const [festivals, setFestivals] = useState<Festival[]>([])
  useEffect(() => {
    let cancelled = false
    searchFestivals(lang)
      .then((xs) => {
        if (!cancelled) setFestivals(xs)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [lang])
  const weekendFestivals = useMemo(
    () => festivals.filter((f) => overlapsWeekend(f, weekend)),
    [festivals, weekend],
  )
  const festivalRegions = useMemo(
    () => new Set(weekendFestivals.map((f) => f.sigunguCode).filter((c): c is number => !!c)),
    [weekendFestivals],
  )

  // ── 강수확률 — 한적 후보 상위 RAIN_POOL 곳만 (22곳 전부 부르지 않는다). 추천은 이 안에서만 고른다 ──
  // 출처(forecast/climatology)를 같이 들고 있어야 한다 — 주말이 단기예보 범위(약 3일) 밖인
  // 일·월·화·수에는 전부 평년값이 오는데, 그걸 예보인 양 보여 주면 안 된다.
  // null = 조회했지만 못 받음(다시 부르지 않는다).
  const [rainByRegion, setRainByRegion] = useState<Map<number, { pct: number; source: WeatherHint['source'] } | null>>(
    new Map(),
  )
  /*
   * 조회 대상일 — 일요일에 보면 토요일은 이미 지나 예보가 없다. 아직 안 지난 주말 날짜를 본다.
   * (월~토는 토요일, 일요일은 일요일.)
   */
  const rainDate = useMemo(
    () => (weekend.satYmd >= toYmd(new Date()) ? weekend.sat : weekend.sun),
    [weekend],
  )
  const rainTargets = useMemo(() => {
    const asc = [...visits].sort((a, b) => a.visitors - b.visitors)
    return asc
      .filter((v) => v.sigunguCode !== ULLEUNG_CODE && !festivalRegions.has(v.sigunguCode))
      .slice(0, RAIN_POOL)
      .map((v) => v.sigunguCode)
  }, [visits, festivalRegions])
  useEffect(() => {
    let cancelled = false
    const missing = rainTargets.filter((c) => !rainByRegion.has(c))
    if (missing.length === 0) return
    void Promise.all(
      missing.map((c) =>
        fetchRainChance(c, rainDate).then(
          (w) => [c, { pct: Math.round(w.rainChance * 100), source: w.source }] as const,
          () => [c, null] as const,
        ),
      ),
    ).then((pairs) => {
      if (cancelled) return
      setRainByRegion((cur) => {
        const next = new Map(cur)
        for (const [c, r] of pairs) next.set(c, r)
        return next
      })
    })
    return () => {
      cancelled = true
    }
    // rainByRegion 은 이 effect 가 채우는 값 — deps 에 넣으면 자기 자신을 다시 부른다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rainTargets, rainDate])

  // ── 카테고리별 시·군 장소 수 (탭·대안 공용, 카테고리 단위 캐시) ──
  const [counts, setCounts] = useState<Partial<Record<CategoryId, Map<number, number>>>>({})
  /** 장소 수 조회 실패 — 카테고리 id, 또는 Q2 대상은 `t${시군코드}`. '불러오는 중'으로 남겨 두지 않기 위해 따로 든다. */
  const [countFail, setCountFail] = useState<Set<string>>(new Set())
  const festCounts = useMemo(() => {
    const m = new Map<number, number>()
    for (const f of weekendFestivals) if (f.sigunguCode) m.set(f.sigunguCode, (m.get(f.sigunguCode) ?? 0) + 1)
    return m
  }, [weekendFestivals])
  const loadCounts = (cat: CategoryId) => {
    if (counts[cat]) return
    const done = (m: Map<number, number>) => setCounts((cur) => (cur[cat] ? cur : { ...cur, [cat]: m }))
    if (cat === 'templestay') {
      void fetchTemples(undefined, lang).then((xs) => {
        const m = new Map<number, number>()
        for (const x of xs) if (x.sigunguCode) m.set(x.sigunguCode, (m.get(x.sigunguCode) ?? 0) + 1)
        done(m)
      })
      return
    }
    if (cat === 'festival') return // 축제는 아래 festCounts — 축제 목록이 늦게 와도 따라오게 캐시하지 않는다
    void runPool(SIGUNGUS, (sg) =>
      countWithRetry({ lang, sigunguCode: sg.code, category: cat }).then((n) => [sg.code, n] as const),
    ).then((pairs) => {
      const ok = pairs.filter((p): p is readonly [number, number] => p[1] !== undefined)
      // 대부분 못 받았으면 순위를 내지 않는다(받은 몇 곳만으로 매긴 순위는 틀린 답이다).
      if (ok.length < SIGUNGUS.length / 2) setCountFail((cur) => new Set(cur).add(cat))
      else done(new Map(ok))
    })
  }

  // ── Q1 ──
  /*
   * 후보 제외에는 시·군별로 값이 갈리는 단기예보만 쓴다. 중기예보(광역)와 평년값은
   * 22개 시·군이 전부 같은 값이라 거르는 의미가 없고, 그 값이 기준치를 넘는 날에는
   * 후보가 통째로 사라진다.
   */
  const rainForecast = useMemo(() => {
    const m = new Map<number, number>()
    for (const [code, r] of rainByRegion) if (r?.source === 'forecast') m.set(code, r.pct)
    return m
  }, [rainByRegion])
  /*
   * 날씨를 확인한 후보 안에서만 고른다. 예전엔 상위 6곳만 날씨를 보고 전체에서 골라서,
   * 6곳이 다 비 예보면 날씨를 모르는 7위 이하가 '조용해요'로 추천됐다(그 카드의 날씨는 '—').
   */
  const rainReady = rainTargets.every((c) => rainByRegion.has(c))
  const quietPicks = useMemo(
    () =>
      rainReady
        ? pickQuietRegions({ visits: visits.filter((v) => rainTargets.includes(v.sigunguCode)), festivalRegions, rainByRegion: rainForecast })
        : [],
    [visits, rainTargets, rainReady, festivalRegions, rainForecast],
  )
  const isRainy = (code: number) => (rainForecast.get(code) ?? 0) >= RAIN_MAX
  /** 추천된 곳 가운데 비 예보인 곳이 있다 = 비를 피해 고를 수 없었다. */
  const rainWide = quietPicks.some((v) => isRainy(v.sigunguCode))
  /** 추천보다 한적하지만 비 예보라 뺀 곳 — 왜 1위가 추천에 없는지 밝힌다. */
  const skippedForRain = useMemo(() => {
    const last = quietPicks.at(-1)
    if (!last || rainWide) return []
    return visits
      .filter((v) => rainTargets.includes(v.sigunguCode) && v.visitors < last.visitors && isRainy(v.sigunguCode) && !quietPicks.includes(v))
      .sort((a, b) => a.visitors - b.visitors)
      .slice(0, 3)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quietPicks, rainWide, visits, rainTargets, rainForecast])
  const busiest = useMemo(() => busiestRegions(visits, 2), [visits])
  const maxV = busiest[0]?.visitors ?? 0
  const festNames = useMemo(
    () => [...festivalRegions].filter((c) => !busiest.some((b) => b.sigunguCode === c)).slice(0, 3).map(name),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [festivalRegions, busiest, lang],
  )
  const joinNames = (codes: number[], sep: string) => codes.map(name).join(sep)
  const ko = lang === 'ko'
  const quietStr = joinNames(quietPicks.map((v) => v.sigunguCode), ' · ')
  const busyStr = joinNames(busiest.map((v) => v.sigunguCode), '·')
  const festStr = festNames.join('·')
  const answerValues = {
    quiet: quietStr,
    quietJ: ko && quietPicks.length ? josa(name(quietPicks.at(-1)!.sigunguCode), '이', '가') : '',
    busy: busyStr,
    busyJ: ko && busiest.length ? josa(name(busiest.at(-1)!.sigunguCode), '은', '는') : '',
    fest: festStr,
    festJ: ko && festNames.length ? josa(festNames.at(-1)!, '은', '는') : '',
  }

  // ── Q2 ──
  const chips = useMemo(() => busiestRegions(visits, 5), [visits])
  const [target, setTarget] = useState<number | null>(null)
  const targetCode = target ?? (chips.some((c) => c.sigunguCode === 2) ? 2 : chips[0]?.sigunguCode ?? null)
  const targetVisit = visits.find((v) => v.sigunguCode === targetCode)
  const [targetCounts, setTargetCounts] = useState<Record<number, Partial<Record<CategoryId, number>>>>({})
  useEffect(() => {
    if (targetCode === null || targetCounts[targetCode]) return
    let cancelled = false
    void runPool(CHARACTER_CATS, (c) =>
      countWithRetry({ lang, sigunguCode: targetCode, category: c }).then((n) => [c, n] as const),
    ).then((pairs) => {
      if (cancelled) return
      const defined = pairs.filter((p): p is readonly [CategoryId, number] => p[1] !== undefined)
      // 하나라도 못 받으면 '결'을 정하지 않는다 — 받은 것만으로 고르면 조회 한도 소진 시 캐시에 남은 카테고리가 그 지역의 결로 둔갑한다.
      if (defined.length < CHARACTER_CATS.length) {
        setCountFail((cur) => new Set(cur).add(`t${targetCode}`))
        return
      }
      setTargetCounts((cur) => ({ ...cur, [targetCode]: Object.fromEntries(defined) }))
    })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetCode, lang])
  const bestCat = targetCode !== null ? pickBestCategory(targetCounts[targetCode] ?? {}) : undefined
  useEffect(() => {
    if (bestCat) loadCounts(bestCat)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bestCat])
  const alternatives = useMemo(
    () => (targetCode !== null && bestCat && counts[bestCat] ? alternativesFor(targetCode, visits, counts[bestCat]!) : []),
    [targetCode, bestCat, counts, visits],
  )
  const targetFestivals = weekendFestivals.filter((f) => f.sigunguCode === targetCode)
  const targetLevel = targetVisit ? busyLevel(targetVisit.visitors, maxV) : 1
  const targetCurated = targetCode !== null ? curated.find((c) => c.sigunguCodes.includes(targetCode)) : undefined

  // ── Q3 ──
  const [tab, setTab] = useState<TasteKey>('hanok')
  useEffect(() => {
    loadCounts(tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])
  const tabCounts = tab === 'festival' ? festCounts : counts[tab]
  const rows = useMemo(
    () => (tabCounts ? tasteRanking(tabCounts, visits, { minPlaces: tab === 'templestay' || tab === 'festival' ? 1 : 5 }).slice(0, 8) : []),
    [tabCounts, tab, visits],
  )
  const maxCount = rows.reduce((m, r) => Math.max(m, r.count), 0)
  const levelWord = (lv: number) => t(`insights.now.busy${lv}`)
  const quietClass = (lv: number) => (lv <= 2 ? '' : lv === 3 ? 'is-mid' : 'is-hi')
  const quietWordKey = (lv: number) => (lv <= 2 ? 'quietWord' : lv === 3 ? 'midWord' : 'busyWord')

  if (visits.length === 0) return <p className="now__empty">{t('insights.now.loading')}</p>

  return (
    <>
      {/* 출처 — 화면의 모든 순위·막대가 무엇으로 매겨졌는지 먼저 밝힌다. */}
      <p className="now__source">
        {t('insights.sourceNoYm')}
      </p>

      {/* ── Q1 ── */}
      <section className="now" aria-labelledby="now-q1">
        <div className="now__head">
          <h2 className="now__title" id="now-q1">
            {t('insights.now.q1Title')}
          </h2>
        </div>
        {!rainReady && <p className="now__empty">{t('insights.now.loading')}</p>}
        {quietPicks.length > 0 && busiest.length > 0 && (
          <p className="now__answer">
            {/* 문장마다 한 줄 — 중간에서 끊기지 않게 각각 블록으로 둔다 */}
            <span>
              <Trans i18nKey="insights.now.answerQuiet" values={answerValues} components={{ 1: <b /> }} />
            </span>
            <span>
              <Trans
                i18nKey={festNames.length ? 'insights.now.answerBusy' : 'insights.now.answerBusyNoFest'}
                values={answerValues}
                components={{ 2: <span className="now__busy" /> }}
              />
            </span>
            {rainWide && <span className="now__answer-note">{t('insights.now.answerRainWide')}</span>}
            {skippedForRain.length > 0 && (
              <span className="now__answer-note">
                {t('insights.now.answerSkippedRain', {
                  names: joinNames(skippedForRain.map((v) => v.sigunguCode), '·'),
                  j: ko ? josa(name(skippedForRain.at(-1)!.sigunguCode), '은', '는') : '',
                })}
              </span>
            )}
          </p>
        )}
        <div className="now__cards">
          {quietPicks.map((v) => {
            const rank = quietRankOf(visits, v.sigunguCode) ?? 0
            const rain = rainByRegion.get(v.sigunguCode)
            const nFest = weekendFestivals.filter((f) => f.sigunguCode === v.sigunguCode).length
            const wr = weekendRatio(v)
            const trend = changePct(v.visitors, v.prevVisitors)
            return (
              <article key={v.sigunguCode} className="now-card">
                <div className="now-card__top">
                  <span className="now-card__name">{name(v.sigunguCode)}</span>
                  <span className="now-card__rank">
                    {rank === 1
                      ? t('insights.now.rankTop', { total: visits.length })
                      : t('insights.now.rankNth', { n: rank })}
                  </span>
                </div>
                <div className="now-meter" aria-hidden>
                  <i style={{ width: `${Math.max(3, (v.visitors / (maxV || 1)) * 100)}%` }} />
                </div>
                <div className="now-meter__cap">
                  <span>{fmtMetric(v.visitors)}</span>
                  {v.visitors > 0 && (
                    <span>{t('insights.now.ofMax', { name: name(busiest[0].sigunguCode), n: Math.round(maxV / v.visitors) })}</span>
                  )}
                </div>
                <ul className="now-card__facts">
                  <li>
                    <b>{t('insights.now.weather')}</b>
                    {!rain
                      ? '—'
                      : rain.source === 'forecast'
                        ? t('insights.now.rain', { n: rain.pct })
                        : rain.source === 'mid-forecast'
                          ? t('insights.now.rainMid', { n: rain.pct })
                          : t('insights.now.rainNormal', { n: rain.pct })}
                  </li>
                  <li>
                    <b>{t('insights.now.festivalOverlap')}</b>
                    {nFest === 0 ? t('insights.now.none') : t('insights.now.festivalCount', { n: nFest })}
                  </li>
                  {wr !== undefined && (
                    <li>
                      <b>{t('insights.now.weekendLabel')}</b>
                      {wr > 0.9 && wr < 1.1 ? t('insights.now.weekendSame') : t('insights.now.weekendX', { n: wr })}
                    </li>
                  )}
                  {trend !== undefined && (
                    <li>
                      <b>{t('insights.now.trendLabel')}</b>
                      {t('insights.now.trendVal', { pct: signed(trend) })}
                    </li>
                  )}
                  {v.lastYearVisitors !== undefined && (
                    <li>
                      <b>{t('insights.now.lastYearLabel', { month: monthName })}</b>
                      {fmtMetric(v.lastYearVisitors)}
                    </li>
                  )}
                </ul>
                <Link to={courseUrl('hidden_gb', [v.sigunguCode])} className="now-cta">
                  <span>{t('insights.now.makeCourse', { name: name(v.sigunguCode), ro: josa(name(v.sigunguCode), '으로', '로') })}</span>
                  <span aria-hidden>→</span>
                </Link>
              </article>
            )
          })}
        </div>
        {/* 요일·국적으로 본 같은 통계 — 외국어 화면에서는 외국인 쪽을 먼저 둔다. */}
        {(surge.length > 0 || foreignTop.length > 0) && (
          <div className={clsx('now__grid2 now__grid2--even', lang !== 'ko' && 'now__grid2--flip')}>
            {surge.length > 0 && (
              <div className="now-panel">
                <h3 className="now-panel__title">{t('insights.now.surgeTitle')}</h3>
                <p className="now-panel__note now-panel__note--muted">{t('insights.now.surgeHint')}</p>
                <ul className="now-list">
                  {surge.map(({ visit, ratio }) => (
                    <li key={visit.sigunguCode}>
                      <span className="now-list__nm">{name(visit.sigunguCode)}</span>
                      <span>
                        <b>{t('insights.now.surgeX', { n: ratio })}</b> ·{' '}
                        {t('insights.now.weekdayDaily', { n: fmtMetricShort(visit.weekdayAvg ?? 0) })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {foreignTop.length > 0 && (
              <div className="now-panel">
                <h3 className="now-panel__title">{t('insights.now.foreignTitle')}</h3>
                <p className="now-panel__note now-panel__note--muted">{t('insights.now.foreignHint')}</p>
                <ul className="now-list now-list--plain">
                  {foreignTop.map((v) => (
                    <li key={v.sigunguCode}>
                      <span className="now-list__nm">{name(v.sigunguCode)}</span>
                      <span>
                        <b>{fmtMetricShort(v.foreign ?? 0)}</b> · {t('insights.now.foreignShare', { pct: foreignShare(v) })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>

      {/* ── Q2 ── */}
      {targetCode !== null && targetVisit && (
        <section className="now" aria-labelledby="now-q2">
          <div className="now__head">
            <h2 className="now__title" id="now-q2">
              {t('insights.now.q2Title')}
              <small>{t('insights.now.q2Sub')}</small>
            </h2>
          </div>
          <div className="now__chips" role="group" aria-label={t('insights.now.q2Title')}>
            {chips.map((c) => (
              <button
                key={c.sigunguCode}
                type="button"
                className="now-chip"
                aria-pressed={c.sigunguCode === targetCode}
                onClick={() => setTarget(c.sigunguCode)}
              >
                {name(c.sigunguCode)} <span className="now-chip__n">{fmtMetricShort(c.visitors)}</span>
              </button>
            ))}
            {/* 상위 5곳 밖의 시·군도 고를 수 있게 — 나머지 전부. */}
            <select
              className="now-select"
              aria-label={t('insights.now.pickOther')}
              value={chips.some((c) => c.sigunguCode === targetCode) ? '' : targetCode}
              onChange={(e) => e.target.value && setTarget(Number(e.target.value))}
            >
              <option value="">{t('insights.now.pickOther')}</option>
              {visits
                .filter((v) => !chips.some((c) => c.sigunguCode === v.sigunguCode))
                .map((v) => (
                  <option key={v.sigunguCode} value={v.sigunguCode}>
                    {name(v.sigunguCode)}
                  </option>
                ))}
            </select>
          </div>
          <div className="now__grid2">
            <div className="now-panel">
              <h3 className="now-panel__title">{t('insights.now.thisWeekend', { name: name(targetCode) })}</h3>
              <div className="now-lvl">
                <span className={clsx('now-lvl__word', targetLevel <= 2 && 'now-lvl__word--calm')}>{levelWord(targetLevel)}</span>
                <span className="now-lvl__sub">
                  {t('insights.now.busySub', {
                    metric: fmtMetric(targetVisit.visitors),
                    rank: visits.length - (quietRankOf(visits, targetCode) ?? visits.length) + 1,
                  })}
                </span>
              </div>
              <div className={clsx('now-segs', targetLevel <= 2 && 'now-segs--calm')} aria-hidden>
                {[1, 2, 3, 4, 5].map((i) => (
                  <i key={i} className={i <= targetLevel ? 'is-on' : undefined} />
                ))}
              </div>
              {targetVisit.weekendAvg !== undefined && targetVisit.weekdayAvg !== undefined && (
                <p className="now-panel__note">
                  {t((weekendRatio(targetVisit) ?? 0) >= SURGE_MIN ? 'insights.now.weekdayTip' : 'insights.now.weekdayFlat', {
                    we: fmtMetricShort(targetVisit.weekendAvg),
                    wd: fmtMetricShort(targetVisit.weekdayAvg),
                  })}
                </p>
              )}
              <div className="now-badges">
                {changePct(targetVisit.visitors, targetVisit.prevVisitors) !== undefined && (
                  <span className="now-bd">
                    {t('insights.now.trendVal', { pct: signed(changePct(targetVisit.visitors, targetVisit.prevVisitors)!) })}
                  </span>
                )}
                {foreignShare(targetVisit) !== undefined && (
                  <span className="now-bd">{t('insights.now.bdForeign', { pct: foreignShare(targetVisit) })}</span>
                )}
                {targetFestivals.length === 0 ? (
                  <span className="now-bd now-bd--ok">{t('insights.now.noFest')}</span>
                ) : (
                  <span className="now-bd now-bd--fest">{t('insights.now.hasFest', { n: targetFestivals.length })}</span>
                )}
                {bestCat && targetCounts[targetCode]?.[bestCat] ? (
                  <span className="now-bd">
                    {t('insights.now.strong', { cat: catLabel(bestCat), n: targetCounts[targetCode]![bestCat] })}
                  </span>
                ) : null}
              </div>
              <div className="now__related">
                <RelatedSpots key={targetCode} sigunguCode={targetCode} limit={6} />
              </div>
              <Link
                to={targetCurated ? `/?curated=${targetCurated.id}` : courseUrl('known_gb', [targetCode])}
                className="now-cta now-cta--ink"
              >
                {/* 한적한 곳을 골랐으면 "그래도"가 어색하다 */}
                <span>{t(targetLevel <= 2 ? 'insights.now.makeCourse' : 'insights.now.stillGo', { name: name(targetCode), ro: josa(name(targetCode), '으로', '로') })}</span>
                <span aria-hidden>→</span>
              </Link>
            </div>
            <div className="now-panel">
              <h3 className="now-panel__title">
                {t('insights.now.altTitle', { cat: bestCat ? catLabel(bestCat) : '…' })}
              </h3>
              {alternatives.length > 0 ? (
                <div className="now-alt">
                  {alternatives.map((a) => (
                    <Link
                      key={a.sigunguCode}
                      to={courseUrl(bestCat === 'hanok' ? 'hanok_emotion' : bestCat === 'temple' ? 'temple_healing' : 'known_gb', [a.sigunguCode])}
                      className="now-alt__card"
                    >
                      <span className="now-alt__name">{name(a.sigunguCode)}</span>
                      <span className="now-alt__cmp">
                        <Trans
                          i18nKey="insights.now.altCmp"
                          values={{ metric: metricName, name: name(targetCode), n: Math.max(2, Math.round(1 / Math.max(a.ratio, 1e-6))), cat: bestCat ? catLabel(bestCat) : '', count: a.count }}
                          components={{ 1: <b /> }}
                        />
                      </span>
                      <span className="now-alt__go">{t('insights.now.altGo', { name: name(a.sigunguCode), ro: josa(name(a.sigunguCode), '으로', '로') })}</span>
                    </Link>
                  ))}
                </div>
              ) : bestCat && counts[bestCat] ? (
                <p className="now__empty">{t('insights.now.altNone', { name: name(targetCode), cat: catLabel(bestCat) })}</p>
              ) : countFail.has(`t${targetCode}`) || (bestCat && countFail.has(bestCat)) ? (
                <p className="now__empty">{t('insights.now.countFail')}</p>
              ) : (
                <p className="now__empty">{t('insights.now.loading')}</p>
              )}
              <p className="now-panel__note now-panel__note--muted">
                {t('insights.now.altRule', { metric: metricName, name: name(targetCode) })}
              </p>
            </div>
          </div>
        </section>
      )}

      {/* ── Q3 ── */}
      <section className="now" aria-labelledby="now-q3">
        <div className="now__head">
          <h2 className="now__title" id="now-q3">
            {t('insights.now.q3Title')}
            <small>{t('insights.now.q3Sub')}</small>
          </h2>
        </div>
        <div className="now__tabs" role="tablist">
          {TASTES.map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              className="now-tab"
              aria-selected={tab === k}
              onClick={() => setTab(k)}
            >
              {catLabel(k)}
            </button>
          ))}
        </div>
        {rows.length > 0 ? (
          <div className="now-rows">
            <div className="now-rows__head" aria-hidden>
              <span />
              <span>{t('insights.now.colRegion')}</span>
              <span>{t('insights.now.colCount', { cat: catLabel(tab) })}</span>
              <span>{t('insights.now.colBusy')}</span>
              <span />
            </div>
            {rows.map((r, i) => {
              const lv = busyLevel(r.visitors, maxV)
              return (
                <Link
                  key={r.sigunguCode}
                  to={courseUrl(TASTE_PROFILE[tab], [r.sigunguCode])}
                  className={clsx('now-row', r.sparse && 'now-row--sparse')}
                >
                  <span className="now-row__rk">{i + 1}</span>
                  <span className="now-row__nm">{name(r.sigunguCode)}</span>
                  {/* 막대와 개수는 한 줄로 — 개수를 막대 위에 띄우면 좁은 화면에서 행 테두리에 붙는다. */}
                  <span className="now-row__count" aria-hidden>
                    <span className="now-row__bar">
                      <i style={{ width: `${Math.max(4, (r.count / (maxCount || 1)) * 100)}%` }} />
                    </span>
                    <span className="now-row__n">{t('insights.now.countUnit', { n: r.count })}</span>
                  </span>
                  <span className="now-row__quiet">
                    <i className={quietClass(lv) || undefined} />
                    {t(`insights.now.${quietWordKey(lv)}`, { n: fmtMetricShort(r.visitors) })}
                  </span>
                  <span className="now-row__go">{t('insights.now.rowGo')}</span>
                </Link>
              )
            })}
          </div>
        ) : (
          <p className="now__empty">
            {tab === 'festival'
              ? t('insights.now.q3NoFest')
              : countFail.has(tab)
                ? t('insights.now.countFail')
                : t('insights.now.q3Empty')}
          </p>
        )}
      </section>
    </>
  )
}
