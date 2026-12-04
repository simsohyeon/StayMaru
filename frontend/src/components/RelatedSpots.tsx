import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { searchPlaces } from '@/api/tour'
import {
  fetchRelatedByArea,
  fetchRelatedByKeyword,
  type BigDataResult,
  type BigDataStatus,
  type RelatedSpot,
} from '@/api/bigdata'
import { useSettings } from '@/stores/settings'

/**
 * 빅데이터 기반 "함께 찾은 곳" 연관 추천 (TarRlteService1).
 *
 *  - keyword 모드: 특정 관광지명으로 함께 본/방문한 관광지 (PlaceDetail).
 *  - sigunguCode 모드: 해당 시군에서 빅데이터가 주목한 관광지.
 *
 * 데이터가 없거나(미구독·빈응답·에러) showWhenEmpty=false 면 아무것도 렌더하지 않아
 * 화면이 깔끔하게 유지된다. 가짜 데이터는 절대 만들지 않는다.
 * (활용신청 후 자동으로 채워진다 — 데이터 활용도 심사 포인트.)
 */
/** 연관 관광지 API 의 분류명은 한국어로만 온다 — 외국어 화면용 표기. 표에 없으면 원문 그대로. */
const RELATED_CAT: Record<string, Partial<Record<string, string>>> = {
  관광지: { en: 'Attraction', ja: '観光地', zh: '景点' },
  음식: { en: 'Food', ja: 'グルメ', zh: '美食' },
  숙박: { en: 'Stay', ja: '宿泊', zh: '住宿' },
  쇼핑: { en: 'Shopping', ja: 'ショッピング', zh: '购物' },
  문화시설: { en: 'Culture', ja: '文化施設', zh: '文化设施' },
  레포츠: { en: 'Leisure', ja: 'レジャー', zh: '休闲运动' },
}

export default function RelatedSpots({
  keyword,
  sigunguCode,
  limit = 8,
  showWhenEmpty = false,
}: {
  keyword?: string
  sigunguCode?: number
  limit?: number
  showWhenEmpty?: boolean
}) {
  const { t } = useTranslation()
  const lang = useSettings((s) => s.lang)
  const [spots, setSpots] = useState<RelatedSpot[]>([])
  const [status, setStatus] = useState<BigDataStatus | 'loading'>('loading')
  const navigate = useNavigate()

  // 연관 관광지명은 id가 없으므로, 클릭 시 이름으로 조회해 상세로 이동한다.
  // 조회 실패/무결과면 탐색 검색으로 폴백(연관추천 자체는 항상 살아있게).
  async function openSpot(name: string) {
    try {
      const res = await searchPlaces({ keyword: name, sigunguCode, lang, numOfRows: 5 })
      const hit = res.items?.[0]
      if (hit) {
        navigate(`/place/${hit.id}`, { state: { place: hit } })
        return
      }
    } catch {
      /* 폴백 */
    }
    navigate(`/explore?q=${encodeURIComponent(name)}`)
  }

  useEffect(() => {
    let cancelled = false
    async function run() {
      setStatus('loading')
      const req: Promise<BigDataResult<RelatedSpot>> = keyword
        ? fetchRelatedByKeyword(keyword, lang, limit, sigunguCode)
        : sigunguCode
          ? fetchRelatedByArea(sigunguCode, lang, limit)
          : Promise.resolve({ items: [], status: 'empty' })
      const res = await req
      if (cancelled) return
      setSpots(res.items)
      setStatus(res.status)
    }
    void run()
    return () => {
      cancelled = true
    }
  }, [keyword, sigunguCode, lang, limit])

  if (status === 'loading') {
    return (
      <section className="related-spots">
        <p className="eyebrow">{t('bigdata.relatedTitle')}</p>
        <div className="related-spots__skeletons" aria-hidden>
          {Array.from({ length: 6 }).map((_, i) => (
            <span key={i} className="related-spots__skeleton animate-pulse" />
          ))}
        </div>
      </section>
    )
  }

  if (spots.length === 0) {
    if (!showWhenEmpty) return null
    // 인사이트 페이지 등에서는 활용신청 안내를 노출한다.
    return (
      <section className="related-spots">
        <p className="eyebrow">{t('bigdata.relatedTitle')}</p>
        <p className="related-spots__empty">
          {status === 'not-subscribed'
            ? t('bigdata.notSubscribed')
            : t('bigdata.empty')}
        </p>
      </section>
    )
  }

  return (
    <section className="related-spots">
      <div className="related-spots__head">
        <p className="eyebrow">{t('bigdata.relatedTitle')}</p>
      </div>
      <p className="related-spots__hint">{t('bigdata.relatedHint')}</p>
      <ul className="related-spots__list">
        {spots.map((s) => (
          <li key={`${s.rank}-${s.name}`}>
            <button
              type="button"
              onClick={() => void openSpot(s.name)}
              className="group related-spots__chip w-full text-left"
            >
              <span className="related-spots__name">{s.name}</span>
              {s.categoryName && (
                <span className="related-spots__cat">{RELATED_CAT[s.categoryName]?.[lang] ?? s.categoryName}</span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
