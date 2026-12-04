import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import TopBar from '@/components/TopBar'
import KhsPageHeader from '@/components/khs/KhsPageHeader'
import NowGyeongbuk from '@/components/insights/NowGyeongbuk'
import TodayBrief from '@/components/TodayBrief'
import { computeQuietRegions } from '@/lib/hiddenIndex'
import { findSigungu } from '@/constants/sigungu'
import { fetchGyeongbukVisitors, fetchVisitComparisons, type BigDataStatus, type RegionVisit } from '@/api/bigdata'
import { useSettings } from '@/stores/settings'
import type { Lang } from '@/types/domain'

/**
 * 지금 경북 (/insights) — 여행자의 질문 세 개에 답하는 화면.
 *   Q1 이번 주말 어디 가면 안 붐빌까 · Q2 가려던 곳이 붐비면 대신 어디로 · Q3 내 취향이면 어디가 맞을까
 *
 * 이 화면이 하는 일은 방문자 통계를 받아 오는 것뿐이고, 판단과 표시는 NowGyeongbuk 이 맡는다.
 * 통계는 서버에 적재된 한국관광 데이터랩 수치(api/sync-visits.ts)를 쓴다. 못 받으면 빈 화면 대신
 * 그 사실을 적는다 — 추정 상수로 숫자를 채우면 "방문자"라고 쓰인 자리에 다른 뜻의 값이 들어간다.
 */

export default function Insights() {
  const { t } = useTranslation()
  const lang = useSettings((s) => s.lang)
  const nav = useNavigate()
  const [visits, setVisits] = useState<RegionVisit[]>([])
  const [status, setStatus] = useState<BigDataStatus | 'loading'>('loading')

  useEffect(() => {
    let cancelled = false
    void fetchGyeongbukVisitors().then((res) => {
      if (cancelled) return
      setVisits(res.items)
      setStatus(res.status)
      // 지난달·작년 같은 달 — 적재본에 없을 때만 따로 받아 붙인다. 못 받으면 그 칸만 빠진다.
      if (res.baseYm && res.items.length > 0 && res.items[0].prevVisitors === undefined) {
        void fetchVisitComparisons(res.items, res.baseYm).then(
          (xs) => !cancelled && setVisits(xs),
          () => {},
        )
      }
    })
    return () => {
      cancelled = true
    }
  }, [])

  const compact = useMemo(
    () =>
      new Intl.NumberFormat(
        ({ ko: 'ko', en: 'en', ja: 'ja', zh: 'zh-CN' } as Record<Lang, string>)[lang as Lang] ?? 'ko',
        { notation: 'compact' },
      ),
    [lang],
  )

  /** 주간 방문자수 — 라벨까지 붙인 형태(카드 캡션·Q2 보조문구). */
  const fmtMetric = (v: number) => t('insights.visitorsWeek', { n: compact.format(v) })
  /** 값만 — 칩·표처럼 자리가 좁은 곳. */
  const fmtMetricShort = (v: number) => compact.format(v)

  return (
    <div className="page khs-page">
      <TopBar title={t('insights.title')} />

      <KhsPageHeader title={t('insights.title')} trail={[{ label: t('insights.title') }]} />

      {/* 좌측 소개 레일 없이 단일 컬럼 — 질문 블록이 곧 화면의 도입부다. */}
      <div className="page-body khs-page__body khs-page__body--single insights__body">
        <div className="khs-result-col">
          {/* 오늘의 브리핑 — 오늘 날씨와 한적 1위. 코스는 홈의 자동 생성 경로(?gen=)로 만든다. */}
          <div className="insights__today">
            <TodayBrief
              lang={lang as Lang}
              quietName={findSigungu(computeQuietRegions(visits)[0]?.sigunguCode ?? 0)?.[lang as Lang] ?? ''}
              generating={false}
              onGenerate={(code) => nav(`/?gen=known_gb&sigungu=${code}`)}
            />
          </div>
          {visits.length > 0 ? (
            <NowGyeongbuk
              // 언어가 바뀌면 장소 수(언어별 서비스라 값이 다르다)를 다시 받도록 새로 그린다.
              key={lang}
              visits={visits}
              lang={lang as Lang}
              fmtMetric={fmtMetric}
              fmtMetricShort={fmtMetricShort}
              metricName={t('insights.metricName')}
            />
          ) : (
            <p className="now__empty">
              {status === 'loading' ? t('insights.now.loading') : t('insights.unavailable')}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
