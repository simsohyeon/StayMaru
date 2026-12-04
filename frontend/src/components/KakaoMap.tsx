import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CATEGORY_MAP } from '@/constants/categories'
import type { Course, LatLng, Place } from '@/types/domain'

/**
 * 카카오맵 마커/폴리라인 컴포넌트.
 *
 * - 카카오 SDK는 lazy 로드. 키가 없거나 로드 실패 시 폴백 SVG 미니맵으로 동작.
 * - SDK 사용 시에도 mock 좌표가 그대로 동작하도록 마커는 절대 좌표를 사용.
 */

interface Props {
  course?: Course
  places?: Place[]
  /** 강조 표시할 장소 id */
  highlightedId?: string
  className?: string
  /** 마커 클릭 핸들러 — 지정 시 마커 클릭으로 PlaceDetail 등으로 navigate 가능 */
  onPlaceClick?: (place: Place) => void
}

declare global {
  interface Window {
    // 카카오 지도 JS SDK 는 공식 타입 패키지가 없어 any 로 둔다.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    kakao?: any
  }
}

const KAKAO_KEY = import.meta.env.VITE_KAKAO_MAP_KEY as string | undefined

let sdkPromise: Promise<boolean> | null = null
let warnedNoKey = false

function loadKakao(): Promise<boolean> {
  if (!KAKAO_KEY) {
    if (import.meta.env.DEV && !warnedNoKey) {
      warnedNoKey = true
      console.warn(
        '[kakao] VITE_KAKAO_MAP_KEY 가 설정되지 않았습니다. SVG 폴백 지도로 동작합니다. ' +
          'frontend/.env.local 에 키를 넣고 dev 서버를 재시작하세요.',
      )
    }
    return Promise.resolve(false)
  }
  if (sdkPromise) return sdkPromise
  sdkPromise = new Promise<boolean>((resolve) => {
    if (window.kakao?.maps) return resolve(true)
    const script = document.createElement('script')
    script.src = `https://dapi.kakao.com/v2/maps/sdk.js?appkey=${KAKAO_KEY}&autoload=false`
    script.async = true
    script.onload = () => {
      try {
        window.kakao!.maps.load(() => resolve(true))
      } catch (err) {
        if (import.meta.env.DEV) {
          console.warn('[kakao] SDK init failed:', err)
        }
        resolve(false)
      }
    }
    script.onerror = () => {
      console.warn(
        '[kakao] SDK 스크립트 로드 실패.\n' +
          ` 해결: 카카오 개발자 콘솔 (https://developers.kakao.com) → 내 애플리케이션 → 플랫폼 → Web → 사이트 도메인에\n` +
          ` "${location.origin}" 를 추가하세요. (현재 포트가 5173 이 아니면 그 포트도 함께 추가)`,
      )
      resolve(false)
    }
    document.head.appendChild(script)
  })
  return sdkPromise
}

export default function KakaoMap({ course, places, highlightedId, className, onPlaceClick }: Props) {
  const ref = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState<'pending' | 'ok' | 'fallback'>('pending')

  // course/places 가 바뀔 때만 재계산 — 매 렌더마다 새 배열을 만들면 아래 지도 effect 가 불필요하게 재실행된다.
  // 좌표가 없는 항목(표준데이터 축제 등은 lat/lng 가 0)은 제외한다 — bounds 에 (0,0) 이 들어가면
  // 지도가 한반도 밖까지 맞춰지고, 카카오맵은 국외 타일이 없어 빈 화면이 된다.
  const items: Place[] = useMemo(
    () =>
      (course ? course.items.map((it) => it.place) : places ?? []).filter(
        (p) => Number.isFinite(p.position?.lat) && Number.isFinite(p.position?.lng) && p.position.lat !== 0 && p.position.lng !== 0,
      ),
    [course, places],
  )

  useEffect(() => {
    let cancelled = false
    void loadKakao().then((ok) => {
      if (cancelled) return
      setReady(ok ? 'ok' : 'fallback')
    })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (ready !== 'ok' || !ref.current || items.length === 0) return
    const kakao = window.kakao!
    const center = items[0].position
    const map = new kakao.maps.Map(ref.current, {
      center: new kakao.maps.LatLng(center.lat, center.lng),
      level: 8,
    })

    const bounds = new kakao.maps.LatLngBounds()
    items.forEach((p, i) => {
      const pos = new kakao.maps.LatLng(p.position.lat, p.position.lng)
      bounds.extend(pos)
      if (course) {
        // 코스(동선) 모드 — 번호가 있는 커스텀 핀 하나만. 기본 카카오 마커는 만들지 않는다(핀 중복 방지).
        const color = (CATEGORY_MAP[p.category] ?? CATEGORY_MAP.attraction).markerColor
        const el = document.createElement('div')
        el.style.cssText = `background:${color};color:#fff;border-radius:9999px;width:24px;height:24px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,.25)`
        el.textContent = String(i + 1)
        if (onPlaceClick) {
          el.style.cursor = 'pointer'
          el.addEventListener('click', () => onPlaceClick(p))
        }
        const overlay = new kakao.maps.CustomOverlay({ position: pos, content: el, xAnchor: 0.5, yAnchor: 0.5 })
        overlay.setMap(map)
      } else {
        // 탐색/단일 장소 모드 — 기본 카카오 마커.
        const marker = new kakao.maps.Marker({ map, position: pos, title: p.name })
        if (onPlaceClick) {
          kakao.maps.event.addListener(marker, 'click', () => onPlaceClick(p))
        }
      }
    })
    if (course && items.length > 1) {
      new kakao.maps.Polyline({
        map,
        path: items.map((p) => new kakao.maps.LatLng(p.position.lat, p.position.lng)),
        strokeColor: '#141413',
        strokeOpacity: 0.6,
        strokeWeight: 3,
        strokeStyle: 'shortdash',
      })
    }
    if (items.length > 1) map.setBounds(bounds)
    // 다시 그리기 전에 이전 지도를 비운다 — 안 비우면 순서를 바꿀 때마다 지도가 DOM 에 쌓인다.
    const el = ref.current
    return () => el.replaceChildren()
  }, [ready, items, course, onPlaceClick])

  if (ready === 'fallback') {
    return (
      <FallbackMap
        items={items}
        highlightedId={highlightedId}
        className={className}
        numbered={Boolean(course)}
        onPlaceClick={onPlaceClick}
      />
    )
  }
  return (
    <div
      ref={ref}
      className={className ?? 'kakao-map__container'}
      style={{ minHeight: 240 }}
    />
  )
}

function FallbackMap({
  items,
  highlightedId,
  className,
  numbered,
  onPlaceClick,
}: {
  items: Place[]
  highlightedId?: string
  className?: string
  numbered?: boolean
  onPlaceClick?: (p: Place) => void
}) {
  const { t } = useTranslation()
  if (items.length === 0) {
    return (
      <div
        className={`${className ?? 'kakao-map__fallback-size'} kakao-map__empty`}
      >
        {t('map.noData')}
      </div>
    )
  }
  // 단순한 SVG 미니맵 (좌표를 박스 내부로 정규화)
  const lats = items.map((p) => p.position.lat)
  const lngs = items.map((p) => p.position.lng)
  const minLat = Math.min(...lats) - 0.05
  const maxLat = Math.max(...lats) + 0.05
  const minLng = Math.min(...lngs) - 0.05
  const maxLng = Math.max(...lngs) + 0.05
  const W = 400
  const H = 300
  const project = (p: LatLng) => ({
    x: ((p.lng - minLng) / (maxLng - minLng)) * W,
    y: H - ((p.lat - minLat) / (maxLat - minLat)) * H,
  })
  const points = items.map((p) => project(p.position))
  const pathD = points
    .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
    .join(' ')

  return (
    <div className={`${className ?? 'kakao-map__fallback-size'} kakao-map__wrap`}>
      <svg viewBox={`0 0 ${W} ${H}`} className="kakao-map__svg">
        <defs>
          <pattern id="paper" width="20" height="20" patternUnits="userSpaceOnUse">
            <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#ebe6df" strokeWidth="0.5" />
          </pattern>
        </defs>
        <rect width={W} height={H} fill="url(#paper)" />
        {numbered && items.length > 1 && (
          <path d={pathD} fill="none" stroke="#141413" strokeWidth="2.5" strokeOpacity="0.55" strokeDasharray="6 4" />
        )}
        {points.map((pt, i) => {
          const p = items[i]
          const hl = p.id === highlightedId
          const clickable = !!onPlaceClick
          return (
            <g
              key={p.id}
              onClick={clickable ? () => onPlaceClick!(p) : undefined}
              style={clickable ? { cursor: 'pointer' } : undefined}
            >
              <circle
                cx={pt.x}
                cy={pt.y}
                r={hl ? 14 : numbered ? 11 : 7}
                fill={(CATEGORY_MAP[p.category] ?? CATEGORY_MAP.attraction).markerColor}
                stroke="#fff"
                strokeWidth="2"
              />
              {clickable && (
                <title>{p.name}</title>
              )}
              {numbered && (
                <text
                  x={pt.x}
                  y={pt.y + 4}
                  textAnchor="middle"
                  fontSize="11"
                  fontWeight="700"
                  fill="#fff"
                >
                  {i + 1}
                </text>
              )}
            </g>
          )
        })}
      </svg>
      <div
        className="kakao-map__badge"
        title={t('map.offlineHint')}
      >
        {t('map.offlinePreview')}
      </div>
    </div>
  )
}
