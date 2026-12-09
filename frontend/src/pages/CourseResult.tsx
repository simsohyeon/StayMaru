import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import clsx from 'clsx'
import { askConfirm } from '@/stores/confirm'
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core'
import {
  SortableContext,
  arrayMove,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { MAX_SAVED, useCourses } from '@/stores/courses'
import { useSettings } from '@/stores/settings'
import { useFavorites } from '@/stores/favorites'
import { PROFILE_LABELS } from '@/constants/categories'
import TopBar from '@/components/TopBar'
import KhsPageHeader from '@/components/khs/KhsPageHeader'
import CategoryBadge from '@/components/CategoryBadge'
import { CarIcon, TransitIcon, PencilIcon, RouteIcon, CheckIcon, HandshakeIcon, SparkleIcon, MapIcon, DocumentIcon, FestivalIcon, HeartIcon, CloseIcon, MobileIcon, ShareIcon, BookmarkIcon } from '@/components/icons'
import KakaoMap from '@/components/KakaoMap'
import Thumbnail from '@/components/Thumbnail'
import AddToHomeDialog from '@/components/AddToHomeDialog'
import { encodeShare, shareOrCopy, toastForShareResult } from '@/lib/share'
import { avoidClosedDays, recomputeCourse, reoptimizeCourse, toggleVote } from '@/lib/courseEngine'
import { formatDuration } from '@/lib/duration'
import { useCollab } from '@/stores/collab'
import CollabStart from '@/components/CollabStart'
import CollabPanel from '@/components/CollabPanel'
import { useToasts } from '@/stores/toasts'
import type { Place, CollabContributor, Course, CourseItem } from '@/types/domain'
import { calcSlowIndex, gemNamesOf } from '@/lib/slowIndex'
import { estimateMinutes } from '@/lib/geo'
import { loadVisitorBoost } from '@/api/bigdata'
import { DAY_BUDGET_MIN, LODGING, dayMinutes, daysOf, mealOptions, splitIntoDays } from '@/lib/itinerary'
import { closedOn, ymdOfDay } from '@/lib/openInfo'
import { loadDetail } from '@/api/tour'
import { findSigungu } from '@/constants/sigungu'
import { renderCourseCardBlob } from '@/lib/courseCard'
import { segmentTransitMinutes } from '@/lib/travelTime'

export default function CourseResult() {
  const { t } = useTranslation()
  const nav = useNavigate()
  const lang = useSettings((s) => s.lang)
  const course = useCourses((s) => s.current)
  const save = useCourses((s) => s.save)
  const touch = useCourses((s) => s.touch)
  const isSaved = useCourses((s) => !!s.current && s.saved.some((x) => x.id === s.current!.id))
  const setCurrent = useCourses((s) => s.setCurrent)
  const pushToast = useToasts((s) => s.show)
  const meId = useCollab((s) => s.me.id)
  const publish = useCollab((s) => s.publish)
  const favPlaces = useFavorites((s) => s.places)
  const [addHomeOpen, setAddHomeOpen] = useState(false)
  const [loadingHours, setLoadingHours] = useState(false)
  /**
   * 보기 / 수정 두 모드.
   *
   * 보기 모드는 읽기 좋게만 — 드래그 핸들·삭제·재최적화·찜 추가를 감추고 제목도 h1.
   * '수정' 을 눌러야 코스명과 구성(순서·삭제·추가)을 바꿀 수 있다.
   */
  const [editMode, setEditMode] = useState(false)
  const cancelTitleEdit = useRef(false)

  // DAY 필터 — 지도 마커만 좁혀 본다. 일정 목록과 드래그 순서는 건드리지 않는다.
  const [dayFilter, setDayFilter] = useState<number | null>(null)
  // course 는 이 시점에 아직 undefined 일 수 있다(아래에서 빈 화면으로 분기).
  const dayPlans = useMemo(() => (course ? splitIntoDays(course) : []), [course])
  const meals = useMemo(() => (course ? mealOptions(course, dayPlans) : new Map()), [course, dayPlans])
  const mapCourse = useMemo(() => {
    if (!course || dayFilter === null) return course
    const dp = dayPlans.find((d) => d.day === dayFilter)
    return dp ? { ...course, items: dp.items } : course
  }, [course, dayPlans, dayFilter])

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )

  // 협업 — 기여자 id → 기여자(이름·색) 조회 맵
  const contributorById = useMemo(() => {
    const m = new Map<string, CollabContributor>()
    for (const c of course?.contributors ?? []) m.set(c.id, c)
    return m
  }, [course])

  // 하트 투표 토글 — 코스를 갱신하고 협업 중이면 서버에 반영(publish).
  function handleVote(placeId: string) {
    if (!course) return
    const updated = toggleVote(course, placeId, meId)
    setCurrent(updated)
    touch(updated)
    publish(updated)
  }

  // 코스 공유 URL — 홈 화면에 추가 시 사용자가 다시 같은 코스로 진입. 인코딩(gzip)이 비동기라 상태로 든다.
  const [shareEnc, setShareEnc] = useState<{ id: string; enc: string } | null>(null)
  useEffect(() => {
    if (!course) return
    let cancelled = false
    void encodeShare(course).then((enc) => {
      if (!cancelled) setShareEnc({ id: course.id, enc })
    })
    return () => {
      cancelled = true
    }
  }, [course])
  const shareUrl =
    course && shareEnc && shareEnc.id === course.id
      ? `${location.origin}/course/shared/${shareEnc.enc}`
      : ''

  // document.title 을 코스 제목으로 — OS 의 '홈 화면에 추가' 라벨에 자동 반영된다.
  useEffect(() => {
    if (!course) return
    const prev = document.title
    document.title = `${course.title} · ${t('appName')}`
    return () => {
      document.title = prev
    }
  }, [course, t])

  if (!course) {
    return (
      <div className="page khs-page khs-detail">
        <TopBar back />
        <KhsPageHeader title={t('khs.course.title')} trail={[{ label: t('khs.course.title') }]} />
        <div className="khs-inner khs-detail__inner">
        <div className="course-result__empty">
          <p className="course-result__empty-text">{t('course.empty')}</p>
          <button type="button" className="btn-primary" onClick={() => nav('/')}>
            {t('home.generate')}
          </button>
        </div>
        </div>
      </div>
    )
  }

  // 빈 협업 코스 — "빈 코스로 함께 시작"으로 만든 방. 코스 키를 공유해 친구를 초대하고
  // 찜한 장소를 추가하거나 AI 추천으로 채우는, 함께 채워가는 화면을 보여준다.
  if (course.items.length === 0 && course.collabCode) {
    return (
      <div className="page khs-page khs-detail">
        <TopBar back />
        <KhsPageHeader title={t('khs.course.title')} trail={[{ label: t('khs.course.title') }]} />
        <div className="khs-inner khs-detail__inner">
        <div className="page-body-narrow course-result__stack">
          <header className="course-result__empty-header">
            <span className="course-result__empty-emoji" aria-hidden><HandshakeIcon width={28} height={28} /></span>
            <h1 className="course-result__empty-title">
              {t('collab.emptyTitle')}
            </h1>
            <p className="course-result__empty-body">{t('collab.emptyBody')}</p>
          </header>

          <CollabPanel course={course} shareUrl={shareUrl} />

          <button type="button" className="btn-primary course-result__fill" onClick={() => nav('/')}>
            <SparkleIcon aria-hidden width={15} height={15} /> {t('collab.fillAi')}
          </button>

          {favPlaces.length > 0 && (
            <section className="surface-pane">
              <p className="eyebrow course-result__fav-label">
                {t('favorites.places')} → {t('course.addPlace')}
              </p>
              <div className="course-result__fav-row scrollbar-hide">
                {favPlaces.map((p, idx) => (
                  <button key={p.id} type="button" className="chip" onClick={() => addFavorite(idx)}>
                    + {p.name}
                  </button>
                ))}
              </div>
            </section>
          )}
        </div>
        </div>
      </div>
    )
  }

  // 빈 결과 — generateCourse 가 emptyCourse 를 반환한 경우. 사용자에게 다음 행동 안내.
  if (course.items.length === 0) {
    return (
      <div className="page khs-page khs-detail">
        <TopBar back />
        <KhsPageHeader title={t('khs.course.title')} trail={[{ label: t('khs.course.title') }]} />
        <div className="khs-inner khs-detail__inner">
        <div className="course-result__empty-items">
          <span className="course-result__empty-items-emoji" aria-hidden>
            <MapIcon width={30} height={30} />
          </span>
          <div className="course-result__empty-items-box">
            <h2 className="course-result__empty-items-title">{t('course.emptyItemsTitle')}</h2>
            <p className="course-result__empty-items-body">{t('course.emptyItemsBody')}</p>
          </div>
          <button type="button" className="btn-primary" onClick={() => nav('/')}>
            {t('course.regenerateCta')}
          </button>
        </div>
        </div>
      </div>
    )
  }

  async function handleShare() {
    if (!course) return
    // 카카오 Feed 카드용 — 첫 장소 썸네일을 대표 이미지로, 코스 통계를 설명으로.
    const heroImage = course.items[0]?.place.thumbnail
    const description = `${course.items.length}${t('course.visitedUnit')} · ${course.totalDistanceKm}${t('course.km')} · ${formatDuration(course.estimatedTravelMinutes, t)}`
    const r = await shareOrCopy({
      title: course.title,
      text: description,
      url: shareUrl,
      imageUrl: heroImage,
    })
    toastForShareResult(r, t, pushToast)
  }

  /** 코스 티켓 카드 — Canvas PNG 생성 후 Web Share(파일) 또는 다운로드. */
  async function handleTicket() {
    if (!course) return
    try {
      const idx = calcSlowIndex(course)
      const gems = gemNamesOf(course, lang)
      const blob = await renderCourseCardBlob(course, shareUrl, {
        brand: t('appName'),
        region: t('brand.wordmarkRegion'),
        profileLabel: course.profile ? PROFILE_LABELS[course.profile][lang] : undefined,
        placesUnit: t('course.visitedUnit'),
        km: t('course.km'),
        min: t('course.min'),
        stayLabel: t('course.slow.stayLabel'),
        quietLabel: t('course.slow.quietLabel'),
        stayScore: idx.stayScore,
        quietScore: idx.quietScore,
        gemsLine: gems.length > 0 ? `${t('insights.gemBadge')} · ${gems.join(' · ')}` : undefined,
        scanHint: t('course.cardScan'),
        footer: t('course.slow.eyebrow'),
      })
      const file = new File([blob], 'shimmaru-course.png', { type: 'image/png' })
      if (
        window.matchMedia('(pointer: coarse)').matches &&
        typeof navigator.canShare === 'function' &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({ files: [file], title: course.title })
      } else {
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = 'shimmaru-course.png'
        a.click()
        URL.revokeObjectURL(url)
      }
      pushToast(t('course.cardSaved'), { type: 'success' })
    } catch (e) {
      // 공유 시트에서 사용자가 취소한 경우는 조용히 무시.
      if (e instanceof DOMException && e.name === 'AbortError') return
      pushToast(t('course.cardFailed'), { type: 'error' })
    }
  }



  // ── 인라인 편집 — 변경마다 거리 재계산 후 저장·협업 반영(라이브) ──
  function applyCourse(next: Course) {
    const r = recomputeCourse(next)
    setCurrent(r)
    touch(r)
    publish(r)
  }

  /**
   * 순서 변경 — DAY 경계에 구애받지 않는다.
   *
   * 자동 분할(splitIntoDays)은 일수 기준 quota 로 나누기 때문에, 항목을 옮겨도
   * "DAY 1 에 3곳" 같은 구성이 만들어지지 않았다. 그래서 드래그가 일어나면
   * 지금 보이는 분할을 각 항목의 day 로 고정하고, 옮긴 항목에는 떨어뜨린 자리
   * 이웃의 day 를 준다. 이후로는 사용자가 정한 대로 묶인다.
   */
  function handleDragEnd(e: DragEndEvent) {
    if (!course) return
    const { active, over } = e
    if (!over || active.id === over.id) return
    const oldIdx = course.items.findIndex((i) => i.place.id === active.id)
    const newIdx = course.items.findIndex((i) => i.place.id === over.id)
    if (oldIdx < 0 || newIdx < 0) return

    // 현재 분할을 명시적 day 로 굳힌다 — 첫 드래그 이후에도 보이던 그대로 유지된다.
    const dayById = new Map<string, number>()
    for (const dp of splitIntoDays(course)) {
      for (const it of dp.items) dayById.set(it.place.id, dp.day)
    }
    const targetDay = dayById.get(String(over.id)) ?? dayById.get(String(active.id)) ?? 1
    const moved = arrayMove(course.items, oldIdx, newIdx).map((it) => ({
      ...it,
      day: it.place.id === active.id ? targetDay : (it.day ?? dayById.get(it.place.id) ?? 1),
    }))
    applyCourse({ ...course, items: moved })
  }

  function removeItem(id: string) {
    if (!course) return
    applyCourse({ ...course, items: course.items.filter((i) => i.place.id !== id) })
  }

  function addFavorite(idx: number) {
    if (!course) return
    const fav = favPlaces[idx]
    if (course.items.some((i) => i.place.id === fav.id)) return
    // 수동 분할 중이면 마지막 날에 이어 붙인다(day 없이 두면 별도 묶음이 된다).
    const lastDay = course.items[course.items.length - 1]?.day
    const item: CourseItem = {
      place: fav,
      order: course.items.length + 1,
      distanceFromPrevKm: 0,
      addedBy: meId,
      ...(lastDay != null ? { day: lastDay } : {}),
    }
    applyCourse({ ...course, items: [...course.items, item] })
  }

  function handleReoptimize() {
    if (!course) return
    // 동선을 다시 짜면 수동 일차 배분도 버린다 — 새 순서에 맞춰 자동 분할로 돌아간다.
    const opt = reoptimizeCourse({
      ...course,
      items: course.items.map((it) => {
        const next = { ...it }
        delete next.day
        return next
      }),
    })
    setCurrent(opt)
    touch(opt)
    publish(opt)
    pushToast(t('collab.reoptimized', { km: opt.totalDistanceKm }), { type: 'success' })
  }

  /**
   * 운영시간·휴무·예약 정보 불러오기 — 장소마다 상세 조회가 필요해 누를 때만 부른다.
   * 불러온 뒤 확인된 휴무일과 겹친 방문지는 문 여는 날로 옮긴다(옮길 날이 없으면 경고로 남긴다).
   */
  async function handleLoadHours() {
    if (!course || loadingHours) return
    setLoadingHours(true)
    try {
      const details: Partial<Place>[] = await Promise.all(
        course.items.map((it) => (it.place.infoChecked ? Promise.resolve({}) : loadDetail(it.place.id, it.place.contentTypeId, lang))),
      )
      if (details.every((d, i) => !course.items[i].place.infoChecked && Object.keys(d).length === 0)) {
        pushToast(t('course.check.loadFailed'), { type: 'error' })
        return
      }
      const items = course.items.map((it, i) => {
        const d = details[i]
        if (Object.keys(d).length === 0) return it
        const { openHours, restDate, bookingUrl, bookingInfo } = d
        return { ...it, place: { ...it.place, openHours, restDate, bookingUrl, bookingInfo, infoChecked: true } }
      })
      const fixed = avoidClosedDays({ ...course, items })
      applyCourse(fixed.course)
      if (fixed.moved > 0) pushToast(t('course.check.movedToast', { n: fixed.moved }), { type: 'info', duration: 5000 })
    } finally {
      setLoadingHours(false)
    }
  }

  // 제목 편집 확정 — 변경분만 반영(협업 publish 포함).
  function commitTitle(next: string) {
    if (!course) return
    const v = next.trim()
    if (!v || v === course.title) return
    applyCourse({ ...course, title: v })
  }

  return (
    <div className="page khs-page khs-detail">
      <TopBar back />
      {/* KHS breadcrumb — 홈 › 내 코스. 수정·공유는 코스명 옆에 모여 있다(여기 두면 공유가 두 곳이 된다). */}
      <KhsPageHeader title={t('khs.course.title')} trail={[{ label: t('khs.course.title') }]} />

      <div className="khs-inner khs-detail__inner">
      <div className="page-body course-result__body">
        <header className="cr-head">
          <div className="cr-head__main">
          {/* 제목 — 항상 편집 가능(헤딩처럼 보이는 인라인 입력). 원격 변경 시 key 로 재동기화.
              수정·공유는 아이콘으로 제목 바로 옆에 둔다 — 라벨 버튼은 아래 저장 하나로 충분하다. */}
          <div className="course-result__title-wrap">
            {editMode ? (
              <input
                autoFocus
                key={course.title}
                type="text"
                className="course-result__title-input"
                defaultValue={course.title}
                placeholder={t('course.titlePlaceholder')}
                aria-label={t('course.editTitle')}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                  else if (e.key === 'Escape') {
                    cancelTitleEdit.current = true
                    e.currentTarget.blur()
                    setEditMode(false)
                  }
                }}
                onBlur={(e) => {
                  if (cancelTitleEdit.current) cancelTitleEdit.current = false
                  else commitTitle(e.target.value)
                }}
              />
            ) : (
              <h1 className="course-result__title">
                {course.title || t('course.titlePlaceholder')}
              </h1>
            )}
          </div>
          <div className="course-result__badges">
            {course.profile && (
              <span className="badge">{PROFILE_LABELS[course.profile][lang]}</span>
            )}
            {course.hiddenMode && <span className="badge">{t('regions.hiddenBadge')}</span>}
          </div>
          </div>

          {/* 요약 + 주요 액션 — 큰 stat 카드를 제목 줄로 끌어올려 지도·일정을 위로 뺀다. */}
          <div className="cr-head__side print-hide">
            <dl className="cr-head__stats">
              <div className="cr-head__stat">
                <dt>{t('course.distance')}</dt>
                <dd>{course.totalDistanceKm}<span>{t('course.km')}</span></dd>
              </div>
              <div className="cr-head__stat">
                <dt>{t('course.byCar')}</dt>
                <dd>{formatDuration(course.estimatedTravelMinutes, t)}</dd>
              </div>
              <div className="cr-head__stat">
                <dt>{t('course.visited')}</dt>
                <dd>{course.items.length}<span>{t('course.visitedUnit')}</span></dd>
              </div>
            </dl>
            {/* 수정·공유·저장 — 셋 다 아이콘. 통계 오른쪽 끝에 모아 제목 줄을 비워 둔다. */}
            <div className="cr-head__actions">
              <button
                type="button"
                className={clsx('cr-head__icon-btn', editMode && 'cr-head__icon-btn--on')}
                onClick={() => setEditMode((v) => !v)}
                aria-label={editMode ? t('course.editDone') : t('course.editCourse')}
                title={editMode ? t('course.editDone') : t('course.editCourse')}
              >
                {editMode ? <CheckIcon width={18} height={18} /> : <PencilIcon width={18} height={18} />}
              </button>
              <button
                type="button"
                className="cr-head__icon-btn"
                onClick={() => void handleShare()}
                aria-label={t('course.share')}
                title={t('course.share')}
              >
                <ShareIcon width={18} height={18} />
              </button>
              {/* 저장 — 눌러야 내 여행에 들어간다. 저장 전에는 이 기기에 임시 보관만 된다. */}
              <button
                type="button"
                className={clsx('cr-head__save', isSaved && 'cr-head__save--saved')}
                disabled={isSaved}
                onClick={() => {
                  if (save(course)) return pushToast(t('course.savedToast'), { type: 'success' })
                  // 상한 — 저장하지 않고 코스는 화면에 그대로 둔다.
                  void askConfirm({
                    message: t('course.saveLimit', { max: MAX_SAVED }),
                    confirmLabel: t('course.saveLimitGo'),
                    cancelLabel: t('common.close'),
                  }).then((go) => go && nav('/my'))
                }}
              >
                <BookmarkIcon width={16} height={16} aria-hidden />
                {isSaved ? t('course.saved') : t('course.save')}
              </button>
            </div>
          </div>
        </header>

        {/* Map (IDE-pane analog) + List */}
        <div className="course-result__layout print-list-only">
          <div className="course-result__map-pane print-hide">
            {dayPlans.length > 1 && (
              <div className="cr-daychips" role="group" aria-label={t('course.dayFilter')}>
                <button
                  type="button"
                  aria-pressed={dayFilter === null}
                  className={clsx('cr-daychip', dayFilter === null && 'cr-daychip--on')}
                  onClick={() => setDayFilter(null)}
                >
                  {t('course.dayAll')}
                </button>
                {dayPlans.map((dp) => (
                  <button
                    key={dp.day}
                    type="button"
                    aria-pressed={dayFilter === dp.day}
                    className={clsx('cr-daychip', dayFilter === dp.day && 'cr-daychip--on')}
                    onClick={() => setDayFilter(dayFilter === dp.day ? null : dp.day)}
                  >
                    {t('course.dayNth', { n: dp.day })}
                  </button>
                ))}
              </div>
            )}
            <KakaoMap course={mapCourse} className="course-result__map" />
          </div>

          <div className="course-result__list-col">
            {editMode && (
            <div className="course-result__list-head print-hide">
              <p className="course-result__reorder-hint">{t('course.reorderHint')}</p>
              {course.items.length >= 3 && (
                <button type="button" className="btn-ghost-outline" onClick={handleReoptimize}>
                  <RouteIcon className="h-4 w-4" /> {t('collab.reoptimize')}
                </button>
              )}
            </div>
            )}

            <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
              <SortableContext items={course.items.map((i) => i.place.id)} strategy={verticalListSortingStrategy}>
                {/* 날짜별 일정표 — 숙박(한옥/템플스테이) 앵커 기준 DAY 분할. 표시 전용(데이터 불변). */}
                <ol className="course-result__list">
                  {(() => {
                    const multiDay = dayPlans.length > 1
                    let idx = 0
                    return dayPlans.map((dp) => (
                      <Fragment key={dp.day}>
                        {multiDay && (
                          <li className="cr-day" aria-label={`DAY ${dp.day}`}>
                            <span className="cr-day__label">
                              DAY {dp.day}
                              {course.dateRange && ` · ${dayDateLabel(course.dateRange.start, dp.day, lang)}`}
                            </span>
                            <span className="cr-day__meta">
                              {dp.items.length}
                              {t('course.visitedUnit')} · {dp.distanceKm}
                              {t('course.km')} ·{' '}
                              {t('course.dayTime', {
                                travel: formatDuration(dayMinutes(dp.items).travel, t),
                                stay: formatDuration(dayMinutes(dp.items).stay, t),
                              })}
                              {dayMinutes(dp.items).total > DAY_BUDGET_MIN && (
                                <b className="cr-note--warn"> · {t('course.check.overBudget', { hours: DAY_BUDGET_MIN / 60 })}</b>
                              )}
                            </span>
                            <span className="cr-day__rule" aria-hidden />
                          </li>
                        )}
                        {dp.items.map((it, i) => {
                          idx++
                          return (
                            <SortableRow
                              key={it.place.id}
                              item={it}
                              index={idx}
                              lang={lang}
                              visitYmd={course.dateRange ? ymdOfDay(course.dateRange.start, dp.day) : undefined}
                              nightStay={dp.day < dayPlans.length && i === dp.items.length - 1 && LODGING.has(it.place.category)}
                              collab={Boolean(course.collabCode)}
                              editable={editMode}
                              voted={(it.votes ?? []).includes(meId)}
                              voteCount={(it.votes ?? []).length}
                              contributor={it.addedBy ? contributorById.get(it.addedBy) : undefined}
                              onOpen={() => nav(`/place/${it.place.id}`, { state: { place: it.place } })}
                              onVote={() => handleVote(it.place.id)}
                              onRemove={() => removeItem(it.place.id)}
                            />
                          )
                        })}
                        {/* 식사 후보 — 그날 동선에서 가까운 맛집. 방문지가 아니라 참고용이라 번호·거리 합계에 넣지 않는다. */}
                        {meals.get(dp.day) && (
                          <li className="cr-meal">
                            <span className="cr-meal__label">{t('course.mealTitle')}</span>
                            {meals.get(dp.day)!.map((m: { place: Place; km: number; near: string }) => (
                              <button
                                key={m.place.id}
                                type="button"
                                className="cr-meal__item"
                                onClick={() => nav(`/place/${m.place.id}`, { state: { place: m.place } })}
                              >
                                <b>{m.place.name}</b>
                                <span>{t('course.mealNear', { name: m.near, km: m.km })}</span>
                              </button>
                            ))}
                          </li>
                        )}
                      </Fragment>
                    ))
                  })()}
                </ol>
              </SortableContext>
            </DndContext>

            {!isSaved && <p className="cr-note print-hide">{t('course.unsavedNote')}</p>}
            {dayPlans.length > 1 &&
              !course.notes?.some((x) => x.code === 'fewPlaces') &&
              dayPlans.length < daysOf(course.duration, course.dateRange) && (
                <p className="cr-note cr-note--warn">{t('course.sparseNote')}</p>
              )}

            <WhyCard course={course} />
            <CheckCard course={course} dayPlans={dayPlans} loading={loadingHours} onLoad={() => void handleLoadHours()} />

            {editMode && favPlaces.length > 0 && (
              <section className="surface-pane course-result__add print-hide">
                <p className="eyebrow course-result__fav-label">
                  {t('favorites.places')} → {t('course.addPlace')}
                </p>
                <div className="course-result__fav-row scrollbar-hide">
                  {favPlaces.map((p, idx) => (
                    <button
                      key={p.id}
                      type="button"
                      className="chip course-result__fav-chip"
                      disabled={course!.items.some((i) => i.place.id === p.id)}
                      onClick={() => addFavorite(idx)}
                    >
                      + {p.name}
                    </button>
                  ))}
                </div>
              </section>
            )}
          </div>
        </div>

        {/* 쉼 지수 · 실시간 협업 — 둘 다 폭을 다 쓰지 않아 넓은 화면에서는 반반으로 나란히 둔다.
            (각 패널 내부는 컨테이너 질의로 자기 폭에 맞춰 다시 배치된다 — 뷰포트가 아니라.) */}
        <div className="course-result__panes">
          <SlowIndexCard course={course} />

          {/* 협업은 PDF/인쇄에서 제외 — 코스 정보만 남긴다. */}
          <div className="print-hide course-result__pane">
            <CollabPanel course={course} shareUrl={shareUrl} />
            {/* 빈 코스로 함께 시작 · 친구 코스 키로 참여 — 홈에서 옮겨 왔다. 이미 방에 있으면 위 패널로 충분하다. */}
            {!course.collabCode && <CollabStart />}
          </div>
        </div>

        {/* actions — 보조(지도·PDF·홈) 그룹 + 주요(저장) */}
        <div className="course-result__actions print-hide">
          <div className="course-result__actions-group">
            <button type="button" className="btn-secondary" onClick={() => nav('/course/map')}>
              <MapIcon aria-hidden width={14} height={14} /> {t('course.viewMap')}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => window.print()}
              title={t('course.pdfHint')}
            >
              <DocumentIcon aria-hidden width={14} height={14} /> {t('course.savePdf')}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => void handleTicket()}
              title={t('course.cardHint')}
            >
              <FestivalIcon aria-hidden width={14} height={14} /> {t('course.ticketCard')}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => setAddHomeOpen(true)}
              title={t('course.addToHomeHint')}
            >
              <MobileIcon aria-hidden width={14} height={14} /> {t('course.addToHome')}
            </button>
          </div>
        </div>
      </div>

      <AddToHomeDialog
        open={addHomeOpen}
        onClose={() => setAddHomeOpen(false)}
        title={course.title}
        url={shareUrl}
      />
      </div>
    </div>
  )
}

/**
 * 코스 방문지 행 — 항상 편집 가능(직접 수정).
 * 드래그 핸들로 순서변경 · 썸네일/이름 클릭으로 상세 · 하트 투표(협업) · ✕ 삭제.
 * 편집 컨트롤(핸들·투표·삭제)은 print-hide 로 인쇄/PDF 에선 숨긴다.
 */
function SortableRow({
  item,
  index,
  lang,
  visitYmd,
  nightStay,
  collab,
  voted,
  voteCount,
  contributor,
  editable,
  onOpen,
  onVote,
  onRemove,
}: {
  item: CourseItem
  index: number
  lang: 'ko' | 'en' | 'ja' | 'zh'
  /** 이 장소를 방문하는 날짜(YYYYMMDD) — 날짜 없는 코스는 undefined */
  visitYmd?: string
  /** 이날 묵는 숙소 */
  nightStay: boolean
  collab: boolean
  /** 수정 모드에서만 순서 변경·삭제를 노출한다. */
  editable: boolean
  voted: boolean
  voteCount: number
  contributor?: CollabContributor
  onOpen: () => void
  onVote: () => void
  onRemove: () => void
}) {
  const { t } = useTranslation()
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: item.place.id,
  })
  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className={clsx('cr-row', isDragging && 'cr-row--dragging')}
    >
      {editable && (
        <button
          type="button"
          className="cr-row__handle print-hide"
          aria-label={t('common.drag')}
          onClick={(e) => e.stopPropagation()}
          {...attributes}
          {...listeners}
        >
          ⋮⋮
        </button>
      )}
      <div className="num-badge">{String(index).padStart(2, '0')}</div>
      <button type="button" className="cr-row__thumb" onClick={onOpen} aria-label={item.place.name}>
        <Thumbnail src={item.place.thumbnail} alt={item.place.name} category={item.place.category} compact />
      </button>
      <button type="button" className="cr-row__main" onClick={onOpen}>
        <span className="cr-row__tagrow">
          <CategoryBadge category={item.place.category} lang={lang} />
          {contributor && (
            <span className="contributor-tag" style={{ backgroundColor: contributor.color }}>
              {contributor.name}
            </span>
          )}
        </span>
        <span className="cr-row__name">{item.place.name}</span>
        {index > 1 && (
          <span className="cr-row__meta">
            +{item.distanceFromPrevKm}{t('course.km')}
            <span className="course-result__seg-sep">·</span>
            <CarIcon aria-hidden width={12} height={12} /> {Math.max(1, estimateMinutes(item.distanceFromPrevKm))}{t('course.min')}
            <span className="course-result__seg-sep">·</span>
            <TransitIcon aria-hidden width={12} height={12} /> {segmentTransitMinutes(item.distanceFromPrevKm)}{t('course.min')}
          </span>
        )}
        <PlaceInfoLine place={item.place} reason={nightStay ? 'lodging' : item.reason} visitYmd={visitYmd} nightStay={nightStay} />
      </button>
      <div className="cr-row__trailing print-hide">
        {collab && (
          <button
            type="button"
            onClick={onVote}
            className={clsx('vote-btn', voted && 'is-on')}
            aria-pressed={voted}
            aria-label={t('collab.vote')}
          >
            <HeartIcon aria-hidden filled={voted} width={13} height={13} /> {voteCount || ''}
          </button>
        )}
        {editable && (
          <button type="button" onClick={onRemove} className="cr-row__remove" aria-label={t('course.remove')}>
            <CloseIcon width={13} height={13} />
          </button>
        )}
      </div>
    </li>
  )
}

/** 방문지 한 줄 정보 — 뽑힌 이유 · 운영시간/휴무(확인된 것만) · 예약. 모르는 값은 '확인 필요'로 적는다. */
function PlaceInfoLine({ place, reason, visitYmd, nightStay }: { place: Place; reason?: CourseItem['reason']; visitYmd?: string; nightStay: boolean }) {
  const { t } = useTranslation()
  const closed = visitYmd ? closedOn(place.restDate, visitYmd) === true : false
  const needsBooking = nightStay || place.category === 'experience' || place.category === 'templestay'
  const parts: string[] = []
  if (reason) parts.push(t(`course.why.reason.${reason}`))
  if (place.category !== 'festival') {
    if (place.openHours) parts.push(t('course.check.hours', { v: clip(place.openHours) }))
    if (place.restDate) parts.push(t('course.check.rest', { v: clip(place.restDate) }))
    if (!place.openHours && !place.restDate) parts.push(t('course.check.needCheck'))
  }
  if (needsBooking) parts.push(place.bookingUrl ? t('course.check.bookingLink') : place.bookingInfo ? t('course.check.booking', { v: clip(place.bookingInfo) }) : t('course.check.bookingNeedCheck'))
  return (
    <span className="cr-row__info">
      {closed && <b className="cr-row__closed">{t('course.check.closedOnDay')}</b>}
      {parts.join(' · ')}
    </span>
  )
}

/** 관광정보 문구는 태그·줄바꿈이 섞여 길다 — 한 줄로 줄인다. */
function clip(s: string): string {
  const v = s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  return v.length > 40 ? `${v.slice(0, 40)}…` : v
}

/** 이렇게 골랐어요 — 지킨 조건(지역·날짜)과 반영한 선호(취향·동반)를 나눠 보이고, 조건을 넓히거나 줄였으면 이유를 적는다. */
function WhyCard({ course }: { course: Course }) {
  const { t } = useTranslation()
  const lang = useSettings((s) => s.lang)
  const name = (c: number) => findSigungu(c)?.[lang] ?? ''
  const days = daysOf(course.duration, course.dateRange)
  const hours = DAY_BUDGET_MIN / 60
  const must = [
    course.baseSigungus.map(name).filter(Boolean).join(' · '),
    course.dateRange ? t('course.why.dates', { start: course.dateRange.start, end: course.dateRange.end, days }) : t('course.why.datesNone', { days }),
  ].filter(Boolean)
  const prefer = [
    ...(course.basis?.profiles ?? (course.profile ? [course.profile] : [])).map((p) => PROFILE_LABELS[p][lang]),
    ...(course.basis?.companions ?? []).map((c) => t(`home.chatbot.companions.${c}`)),
  ]
  const noteText = (x: NonNullable<Course['notes']>[number]) => {
    switch (x.code) {
      case 'baseDropped': return t('course.why.noteBaseDropped', { names: (x.codes ?? []).map(name).join(' · ') })
      case 'poolWidened': return t('course.why.notePoolWidened', { km: x.km })
      case 'fewPlaces': return t(x.days ? 'course.why.noteFewPlacesDays' : 'course.why.noteFewPlaces', { n: x.n, target: x.target, days: x.days })
      case 'noFestival': return t('course.why.noteNoFestival')
      case 'dayTrimmed': return t('course.why.noteDayTrimmed', { n: x.n, hours })
      case 'closedSkipped': return t('course.why.noteClosedSkipped', { n: x.n })
    }
  }
  return (
    <section className="cr-info" aria-label={t('course.why.title')}>
      <h2 className="cr-info__title">{t('course.why.title')}</h2>
      <dl className="cr-info__dl">
        <dt>{t('course.why.must')}</dt>
        <dd>{must.join(' / ')}</dd>
        {prefer.length > 0 && (
          <>
            <dt>{t('course.why.prefer')}</dt>
            <dd>{prefer.join(' · ')}</dd>
          </>
        )}
      </dl>
      <p className="cr-info__line">{t('course.why.defaults', { hours })}</p>
      {(course.notes ?? []).map((x) => (
        <p key={x.code} className="cr-info__line cr-note--warn">{noteText(x)}</p>
      ))}
    </section>
  )
}

/** 출발 전 확인 — 확인하지 못한 운영시간, 휴무일과 겹친 방문지, 숙박 예약, 축제 기간, 이동시간의 기준. */
function CheckCard({ course, dayPlans, loading, onLoad }: { course: Course; dayPlans: ReturnType<typeof splitIntoDays>; loading: boolean; onLoad: () => void }) {
  const { t } = useTranslation()
  const visits = course.items.filter((it) => it.place.category !== 'festival')
  const unknown = visits.filter((it) => !it.place.infoChecked && !it.place.openHours && !it.place.restDate).length
  const start = course.dateRange?.start
  const closedHits = start
    ? dayPlans.flatMap((d) => d.items.filter((it) => closedOn(it.place.restDate, ymdOfDay(start, d.day)) === true).map((it) => ({ name: it.place.name, day: d.day })))
    : []
  const beds = dayPlans.slice(0, -1).map((d) => d.items[d.items.length - 1]?.place).filter((p): p is Place => !!p && LODGING.has(p.category))
  const fests = course.items.map((it) => it.place).filter((p): p is import('@/types/domain').Festival => p.category === 'festival' && 'eventStartDate' in p)
  const ymd = (v: string) => `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`
  return (
    <section className="cr-info" aria-label={t('course.check.title')}>
      <h2 className="cr-info__title">{t('course.check.title')}</h2>
      <ul className="cr-info__list">
        {closedHits.map((x) => (
          <li key={x.name} className="cr-note--warn">{t('course.check.closedWarn', x)}</li>
        ))}
        <li>
          {unknown > 0 ? t('course.check.hoursUnknown', { n: unknown }) : t('course.check.hoursAllKnown')}
          {unknown > 0 && (
            <button type="button" className="btn-ghost-outline cr-info__btn print-hide" disabled={loading} onClick={onLoad}>
              {loading ? t('course.check.loadingHours') : t('course.check.loadHours')}
            </button>
          )}
        </li>
        {beds.length > 0 && <li>{t('course.check.lodging', { names: beds.map((p) => p.name).join(' · ') })}</li>}
        {fests.map((f) => (
          <li key={f.id}>{t('course.check.festival', { name: f.name, start: ymd(f.eventStartDate), end: ymd(f.eventEndDate) })}</li>
        ))}
        <li>{t('course.check.travel')}</li>
      </ul>
    </section>
  )
}

/**
 * Slow Travel Index 카드 — 쉼마루의 정체성을 시각화한다.
 * 머무름 지수와 한적 지수를 0~10 막대로 보여주고, 종합 라벨(쉼형/균형형/활동형)을 함께 노출.
 */
/** n일차의 날짜 — "12. 12. (토)". 시간대 밀림을 피하려 로컬 자정으로 읽는다. */
function dayDateLabel(startIso: string, day: number, lang: string): string {
  const d = new Date(`${startIso}T00:00:00`)
  d.setDate(d.getDate() + day - 1)
  return Number.isNaN(d.getTime()) ? '' : new Intl.DateTimeFormat(lang, { month: 'numeric', day: 'numeric', weekday: 'short' }).format(d)
}

function SlowIndexCard({ course }: { course: import('@/types/domain').Course }) {
  const { t } = useTranslation()
  const lang = useSettings((s) => s.lang)
  // 한적 축은 데이터랩 방문자 통계가 있어야 나온다. 통계는 코스를 '만들 때'만 불러와서, 저장 코스를 열거나
  // 새로고침하면 한적 축이 사라지고 종합 점수가 달라졌다(6.5 균형형 → 9.6 쉼형). 화면에서도 직접 불러온다.
  const [visitorsReady, setVisitorsReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    void loadVisitorBoost()
      .catch(() => undefined)
      .then(() => {
        if (!cancelled) setVisitorsReady(true)
      })
    return () => {
      cancelled = true
    }
  }, [])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- visitorsReady: 통계가 모듈 캐시에 들어온 뒤 다시 계산
  const idx = useMemo(() => calcSlowIndex(course), [course, visitorsReady])
  // 코스가 경유하는 "숨은 보석"(데이터랩 한적 상위 3) 시군 — 데이터 미로드면 빈 배열.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const gemNames = useMemo(() => gemNamesOf(course, lang), [course, lang, visitorsReady])
  const labelTone: Record<typeof idx.label, string> = {
    slow: 'slow-index__label--slow',
    balanced: 'slow-index__label--balanced',
    busy: 'slow-index__label--busy',
  }
  return (
    <section className="card-pad slow-index">
      <header className="slow-index__header">
        <h2 className="slow-index__title">{t('course.slow.title')}</h2>
        <p className="slow-index__body">{t('course.slow.body')}</p>
      </header>

      <div className="slow-index__body-grid">
        {/* 종합 점수 게이지 — 반원 호의 채움이 곧 점수다. 숫자·판정이 한 자리에 모인다. */}
        <div className="slow-index__gauge">
          <div
            className="slow-index__gauge-arc"
            role="img"
            aria-label={t('course.slow.gaugeAria', { score: idx.score.toFixed(1) })}
          >
            <svg viewBox="0 0 200 118" className="slow-index__gauge-svg" aria-hidden>
              <path d={GAUGE_ARC} className="slow-index__gauge-track" />
              <path
                d={GAUGE_ARC}
                className="slow-index__gauge-fill"
                strokeDasharray={GAUGE_LEN}
                strokeDashoffset={GAUGE_LEN * (1 - Math.max(0, Math.min(1, idx.score / 10)))}
              />
            </svg>
            <div className="slow-index__gauge-cap">
              <span className="slow-index__gauge-num">{idx.score.toFixed(1)}</span>
              <span className="slow-index__gauge-max">/ 10</span>
            </div>
          </div>
          <span className={clsx('slow-index__label', labelTone[idx.label])}>
            <span className="slow-index__label-dot" aria-hidden />
            <span className="slow-index__label-text">{t(`course.slow.${idx.label}`)}</span>
          </span>
        </div>

        <div className="slow-index__bars">
          <ScoreBar
            label={t('course.slow.stayLabel')}
            score={idx.stayScore}
            hint={t('course.slow.stayHint', {
              stay: formatDuration(idx.totalStayMinutes, t),
              travel: formatDuration(idx.totalTravelMinutes, t),
            })}
          />
          {/* 한적 지수는 방문자 통계가 있어야 낸다 — 없으면 머무름 축만 보여 준다. */}
          {idx.quietScore !== undefined && (
            <ScoreBar
              label={t('course.slow.quietLabel')}
              score={idx.quietScore}
              hint={t('course.slow.quietHint')}
            />
          )}
        </div>
      </div>

      {/* 숨은 보석 경유 — 데이터랩 한적 상위 3 시군을 지나면 스토리로 강조 */}
      {gemNames.length > 0 && (
        <Link to="/insights" className="slow-index__gems">
          <em className="slow-index__gems-badge">{t('insights.gemBadge')}</em>
          {t('insights.courseGems', { regions: gemNames.join(' · ') })} →
        </Link>
      )}
    </section>
  )
}

/** 반원 게이지 — 반지름 82, 중심 (100,106). 호 길이 = π·82 ≈ 258. */
const GAUGE_ARC = 'M18 106 A82 82 0 0 1 182 106'
const GAUGE_LEN = Math.PI * 82

function ScoreBar({ label, score, hint }: { label: string; score: number; hint: string }) {
  const pct = Math.max(2, Math.min(100, score * 10))
  return (
    <div className="score-bar">
      <div className="score-bar__head">
        <span className="score-bar__label">{label}</span>
        <span className="score-bar__score">
          {score.toFixed(1)} <span className="score-bar__score-max">/ 10</span>
        </span>
      </div>
      <div className="score-bar__track">
        <div className="score-bar__fill" style={{ width: `${pct}%` }} />
      </div>
      <p className="score-bar__hint">{hint}</p>
    </div>
  )
}
