import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import clsx from 'clsx'
import { useSettings } from '@/stores/settings'
import { useContent } from '@/stores/content'
import { useFavorites } from '@/stores/favorites'
import { PROFILE_LABELS } from '@/constants/categories'
import { SIGUNGUS, findSigungu } from '@/constants/sigungu'
import { COMPANIONS } from '@/constants/companions'
import { searchFestivals, searchPlaces, searchAccessiblePlaces, searchPetFriendlyPlaces, loadPlaceById, isoToYmd } from '@/api/tour'
import { generateCourse } from '@/lib/courseEngine'
import { canGenerateRemotely, generateCourseRemote } from '@/api/course'
import { useCourses } from '@/stores/courses'
import OnboardingTour from '@/components/OnboardingTour'
import TopBar from '@/components/TopBar'
import KhsPageHeader from '@/components/khs/KhsPageHeader'
import SmartHints from '@/components/SmartHints'
import KhsDesktopHome from '@/components/khs/KhsDesktopHome'
import { useCollab } from '@/stores/collab'
import { type CuratedCourse } from '@/constants/curatedCourses'
import { fetchRainChance } from '@/api/weather'
import { fetchRelatedByArea, loadVisitorBoost } from '@/api/bigdata'
import { toast } from '@/stores/toasts'
import { CloseIcon, RefreshIcon } from '@/components/icons'
import type { CategoryId, Companion, Course, CourseProfile, DateRange, Festival, Lang, Place, TripDuration } from '@/types/domain'

const PROFILES: CourseProfile[] = [
  'known_gb',
  'hidden_gb',
  'hanok_emotion',
  'temple_healing',
  'experience_focus',
  'festival_link',
]

/** 테마 서비스 → 홈 자동 코스 생성에서 마지막으로 처리한 쿼리 문자열 */
let consumedAutoGen = ''

// Hero 의 빠른 시작 칩 — 큐레이션 코스 ID 매칭. 칩과 카드가 같은 데이터를 공유한다.
// AI 코스 생성 단계 — Cursor 타임라인 pill 매핑
const STAGES = [
  { key: 'thinking', label: 'thinking', pill: 'pill-thinking' },
  { key: 'grep',     label: 'fetching', pill: 'pill-grep' },
  { key: 'read',     label: 'reading',  pill: 'pill-read' },
  { key: 'edit',     label: 'routing',  pill: 'pill-edit' },
  { key: 'done',     label: 'done',     pill: 'pill-done' },
] as const

interface GenInput {
  sigunguCodes: number[]
  range: DateRange
  profiles: CourseProfile[]
  duration: TripDuration
  /** 동반자 — 카테고리 가중치 + 무장애/반려동물 장소 가산. 기본 [] */
  companions?: Companion[]
  /** 운영자가 테마 코스에 고정해 둔 장소의 contentid — 반드시 코스에 들어간다. 기본 [] */
  pinnedIds?: string[]
}

/** builder=true 면 같은 생성 로직으로 조건 선택 화면(/builder)만 그린다. */
export default function Home({ builder = false }: { builder?: boolean }) {
  const { t } = useTranslation()
  const nav = useNavigate()
  const [sp, setSp] = useSearchParams()
  const lang = useSettings((s) => s.lang)
  const favorites = useFavorites((s) => s.places)
  const setCurrent = useCourses((s) => s.setCurrent)
  const saveCourse = useCourses((s) => s.save)
  const setDraft = useCourses((s) => s.setDraft)

  // 공용 코스 생성 상태
  const [generating, setGenerating] = useState(false)
  const [stage, setStage] = useState<number>(-1)
  const [showcaseFestivals, setShowcaseFestivals] = useState<Festival[]>([])

  const [selectedSigungus, setSelectedSigungus] = useState<number[]>([])
  const [range, setRange] = useState<DateRange>(() => defaultRange())
  const [profiles, setProfiles] = useState<CourseProfile[]>([])
  const [companions, setCompanions] = useState<Companion[]>([])
  const duration: TripDuration = useMemo(() => durationFromRange(range), [range])

  useEffect(() => {
    // Festivals 페이지와 캐시 키를 공유해 중복 호출 없음. 사진은 행사 풀 매칭 → 시·군 대표 사진 폴백.
    let cancelled = false
    const pick = (fests: Festival[]) => {
      const today = toYmdLocal(new Date())
      const enriched = fests
        .filter((f) => f.eventEndDate)
        .map((f) => ({ f, status: festivalStatus(f, today) }))
      const order = (s: 'ongoing' | 'upcoming' | 'ended') =>
        s === 'ongoing' ? 0 : s === 'upcoming' ? 1 : 2
      enriched.sort((a, b) => {
        const d = order(a.status) - order(b.status)
        if (d !== 0) return d
        if (a.status === 'ended') return b.f.eventEndDate.localeCompare(a.f.eventEndDate)
        return a.f.eventStartDate.localeCompare(b.f.eventStartDate)
      })
      return enriched.slice(0, 8).map((e) => e.f)
    }
    void searchFestivals(lang)
      .then((fests) => {
        if (cancelled) return
        setShowcaseFestivals(pick(fests))
      })
      .catch(() => {
        if (!cancelled) setShowcaseFestivals([])
      })
    return () => {
      cancelled = true
    }
  }, [lang])

  const summary = useMemo(
    () => buildSummary({ selectedSigungus, duration, profiles, lang, t }),
    [selectedSigungus, duration, profiles, lang, t],
  )

  function resetBuilder() {
    setSelectedSigungus([])
    setRange(defaultRange())
    setProfiles([])
    setCompanions([])
    toast(t('home.builderResetToast'), { type: 'info', duration: 2000 })
  }

  function toggleCompanion(c: Companion) {
    setCompanions((prev) => (prev.includes(c) ? prev.filter((x) => x !== c) : [...prev, c]))
  }

  function toggleProfile(p: CourseProfile) {
    setProfiles((cur) =>
      cur.includes(p) ? cur.filter((x) => x !== p) : [...cur, p],
    )
  }

  const toggleSigungu = (code: number) => {
    setSelectedSigungus((cur) =>
      cur.includes(code) ? cur.filter((c) => c !== code) : [...cur, code].slice(-3),
    )
  }

  async function generateFromInput(input: GenInput) {
    if (generating) return
    setGenerating(true)
    setStage(0)
    try {
      const usedAuto = input.sigunguCodes.length === 0
      const effectiveProfiles: CourseProfile[] =
        input.profiles.length > 0 ? input.profiles : ['known_gb']
      // 자동 거점은 2박 이상일 때만 두 곳 — 1박 이하에 100km 떨어진 안동·경주를 묶으면 한쪽은 동선에서 통째로 빠진다.
      const sigunguCodes = usedAuto
        ? suggestSigungu(effectiveProfiles).slice(0, isValidRange(input.range) && rangeNights(input.range) >= 2 ? 2 : 1)
        : input.sigunguCodes

      if (usedAuto) {
        const names = sigunguCodes
          .map((c) => findSigungu(c))
          .filter(Boolean)
          .map((s) => s![lang as 'ko' | 'en' | 'ja' | 'zh'])
          .join(' · ')
        toast(t('home.autoSigunguToast', { names }), { type: 'info', duration: 4000 })
      }

      let effRange = isValidRange(input.range) ? input.range : undefined
      // 6박 7일까지만 — 그 이상은 장소 수(최대 14곳)가 못 따라가 날이 빈다. 말없이 자르지 않고 알린다.
      if (effRange && rangeNights(effRange) > 6) {
        effRange = { start: effRange.start, end: new Date(Date.parse(effRange.start) + 6 * 86_400_000).toISOString().slice(0, 10) }
        toast(t('home.maxNightsToast'), { type: 'info', duration: 5000 })
      }
      setStage(1)
      const companions = input.companions ?? []
      // 1차: 서버 코스 생성(POST /api/course) — DB 에 적재된 후보로 서버가 통째로 만든다(브라우저는 TourAPI
      // 팬아웃 15~20회를 건너뛴다). 서버가 준비되지 않았거나(DB 미동기화·무장애/반려동물 소스 필요) 실패하면
      // null → 아래 기존 로컬 파이프라인으로 폴백해 기능은 그대로 유지된다.
      const pinnedIds = input.pinnedIds ?? []
      const remote = canGenerateRemotely(companions)
        ? await generateCourseRemote({
            sigunguCodes,
            profiles: effectiveProfiles,
            companions,
            duration: input.duration,
            dateRange: effRange,
            lang,
            favorites,
            pinnedIds,
          })
        : null
      let course: Course
      if (remote) {
        course = remote
        setStage(3)
      } else {
        // 축제·날씨·방문자 통계는 장소 검색과 독립이라 동시에 시작한다(순차 await 면 합산 지연).
        const festRange = effRange
          ? { startYmd: isoToYmd(effRange.start), endYmd: isoToYmd(effRange.end) }
          : undefined
        const festivalsP = searchFestivals(lang, festRange).catch(
          () => [] as Festival[],
        )
        const weatherStartDate = effRange ? new Date(effRange.start) : new Date()
        const weatherP = (
          sigunguCodes.length > 0
            ? fetchRainChance(sigunguCodes[0], weatherStartDate)
            : Promise.resolve(undefined)
        ).catch(() => undefined)
        const visitorP = loadVisitorBoost().catch(() => undefined)
        // 빅데이터 연관 관광지 — 그 시·군에서 실제로 많이 찾는 곳. 엔진이 이름이 맞는 후보에 가산한다.
        // 미구독·실패면 빈 목록(가산 없음)으로 그대로 진행.
        const popularP = Promise.all(
          sigunguCodes.map((c) => fetchRelatedByArea(c, lang, 30).then((r) => r.items.map((s) => s.name)).catch(() => [] as string[])),
        )
        // 고정 장소는 후보 검색에 걸리지 않을 수도 있어 id 로 직접 받아 둔다. 실패한 건은 그냥 빠진다.
        const pinnedP = Promise.all(pinnedIds.map((id) => loadPlaceById(id, lang).catch(() => null)))

        const accessible = companions.includes('accessible')
        const petFriendly = companions.includes('pet')
        // 후보 풀 — (1) 일반 검색 100건을 기본으로 깔고 (2) quota 카테고리(한옥·서원·사찰·체험·시장 + 동반자
        // 시그니처)를 카테고리별 검색으로 보강한다. 제목순 30건만 쓰면 ㄱ·ㄴ 으로 시작하는 곳만 후보가 된다.
        // (3) 무장애/반려동물 전용 소스는 "추가"만 한다 — 전용 결과만 쓰면 취향(프로필)이 통째로 무시된다.
        const cats = candidateCategories(effectiveProfiles, companions)
        const sources: Array<(c: number) => Promise<{ items: Place[] }>> = [
          (c) => searchPlaces({ sigunguCode: c, lang, numOfRows: 1000 }),
          ...cats.map((cat) => (c: number) => searchPlaces({ sigunguCode: c, lang, category: cat, numOfRows: 100 })),
        ]
        if (accessible) sources.push((c) => searchAccessiblePlaces({ sigunguCode: c, lang }))
        if (petFriendly) sources.push((c) => searchPetFriendlyPlaces({ sigunguCode: c, lang }))

        // 시군 한 곳의 일시적 API 실패가 코스 생성 전체를 막지 않도록 부분 성공을 허용한다.
        const placeResults = await Promise.allSettled(
          sigunguCodes.flatMap((c) => sources.map((fn) => fn(c))),
        )
        const bucketed = placeResults.flatMap((r) => (r.status === 'fulfilled' ? r.value.items : []))
        // 일부 소스만 실패하면 남은 것만으로 코스가 만들어진다(예: 조회 한도 소진 시 캐시에 있던 서원만 6곳).
        // 막지는 않되, 평소보다 후보가 적었다는 사실은 알린다.
        const failedSources = placeResults.filter(
          (r) => r.status === 'rejected' || (r.value as { error?: unknown }).error,
        ).length
        const fallback = bucketed.length === 0 ? (await searchPlaces({ lang, numOfRows: 100 })).items : []
        // id 기준 dedup — 무장애+반려동물 동시 선택 시 accessibility 플래그가 유실되지 않게 병합.
        const byId = new Map<string, Place>()
        for (const p of [...bucketed, ...fallback]) {
          const prev = byId.get(p.id)
          byId.set(
            p.id,
            prev ? { ...prev, accessibility: { ...(prev.accessibility ?? {}), ...(p.accessibility ?? {}) } } : p,
          )
        }
        const candidates = [...byId.values()]
        // 불러오기에 실패했고 남은 후보가 한 유형뿐이면(예: 조회 한도 소진 시 캐시에 있던 서원만) 만들지 않는다 —
        // 서원만 6곳인 코스를 '추천'으로 내놓느니 잠시 후 다시 시도하게 한다.
        if (failedSources > 0) {
          const kinds = new Set(candidates.filter((c) => c.category !== 'restaurant').map((c) => c.category))
          // 시·군 전체 검색(각 시·군의 첫 소스)이 후보의 바탕이다. 이게 전부 실패하면 남는 건 캐시에 있던
          // 카테고리 검색뿐이라, 유형이 둘(예: 서원+템플스테이)이어도 사실상 서원만으로 짠 코스가 된다.
          const baseFailed =
            sigunguCodes.length > 0 &&
            sigunguCodes.every((_, i) => {
              const r = placeResults[i * sources.length]
              return r.status === 'rejected' || !!(r.value as { error?: unknown }).error
            })
          if (baseFailed || kinds.size <= 1) {
            toast(t('course.dataUnavailable'), { type: 'error', duration: 6000 })
            return
          }
          toast(t('course.partialData'), { type: 'info', duration: 6000 })
        }

        // 위에서 병렬로 시작해 둔 소스 수거. 축제·날씨는 점수에 직접 쓰여 대기하지만,
        // 방문자 통계는 정적 폴백이 있어 생성을 막지 않고 백그라운드로 둔다.
        setStage(2)
        const festivals = await festivalsP
        setStage(3)
        const weather = await weatherP
        void visitorP // 비블로킹 — 준비되면 쉼 지수에 반영, 아니면 정적 폴백
        const pinned = (await pinnedP).filter((p): p is Place => !!p)
        course = generateCourse({
          candidates: [...candidates, ...pinned.filter((p) => !byId.has(p.id))],
          pinned,
          festivals,
          baseSigungus: sigunguCodes,
          duration: input.duration,
          dateRange: effRange,
          profiles: effectiveProfiles,
          favorites,
          rainHint: weather?.hint,
          companions: input.companions,
          popularNames: interleave(await popularP),
          // 같은 조건으로 다시 만들면 비슷한 급의 다른 장소가 섞이도록 — 인지도 가산(최대 1.8배)보다 작게 둔다.
          variety: 0.25,
          lang,
        })
      }
      // 축제 연계를 골랐는데 해당 지역·기간에 축제가 없어 코스에 못 넣은 경우 안내.
      if (
        effectiveProfiles.includes('festival_link') &&
        !course.items.some((it) => it.place.category === 'festival')
      ) {
        const names = sigunguCodes
          .map((c) => findSigungu(c))
          .filter(Boolean)
          .map((s) => s![lang as 'ko' | 'en' | 'ja' | 'zh'])
          .join(' · ')
        toast(t('home.noFestivalToast', { names: names || t('home.sticky.autoBase') }), {
          type: 'info',
          duration: 4500,
        })
      }
      // 템플스테이 힐링 + 반려동물 — 엔진이 사찰 자리를 비운다(반려동물 동반 불가). 고른 취향이 말없이 사라지지 않게 알린다.
      if (
        effectiveProfiles.includes('temple_healing') &&
        companions.includes('pet') &&
        course.items.length > 0 &&
        !course.items.some((it) => it.place.category === 'temple' || it.place.category === 'templestay')
      ) {
        toast(t('home.petTempleToast'), { type: 'info', duration: 6000 })
      }
      // 고른 지역이 코스에서 통째로 빠졌으면 알린다 — 멀리 떨어진 두 곳을 짧은 기간에 고르면 한쪽은 동선에 못 들어간다.
      const dropped = sigunguCodes.filter((c) => !course.items.some((it) => it.place.sigunguCode === c))
      if (!usedAuto && course.items.length > 0 && dropped.length > 0) {
        const names = dropped.map((c) => findSigungu(c)?.[lang as 'ko' | 'en' | 'ja' | 'zh']).filter(Boolean).join(' · ')
        toast(t('home.droppedBaseToast', { names }), { type: 'info', duration: 6000 })
      }
      setStage(STAGES.length - 1)
      // 협업 방이 활성화된 상태(빈 코스로 함께 시작 등)면, 생성 결과를 그 방에 채워 실시간 공유한다.
      const collab = useCollab.getState()
      const cur = useCourses.getState().current
      if (collab.code && cur?.collabCode === collab.code) {
        const linked: Course = {
          ...course,
          id: cur.id,
          collabCode: collab.code,
          contributors: cur.contributors,
          companionsByContributor: cur.companionsByContributor,
          items: course.items.map((it) => ({ ...it, addedBy: it.addedBy ?? collab.me.id })),
        }
        setCurrent(linked)
        saveCourse(linked)
        collab.publish(linked)
      } else {
        // 만든 코스는 저장하지 않는다 — 결과 화면에서 '저장'을 눌러야 내 여행에 들어간다.
        // 대신 마지막 1건을 임시 보관해, 새로고침하거나 다른 화면에 다녀와도 이어볼 수 있게 한다.
        setCurrent(course)
        if (course.items.length > 0) setDraft(course)
      }
      window.setTimeout(() => nav('/course'), 250)
    } catch (err) {
      console.error('[generateFromInput] failed', err)
      toast(t('course.generateFailed'), { type: 'error', duration: 3500 })
    } finally {
      window.setTimeout(() => {
        setGenerating(false)
        setStage(-1)
      }, 500)
    }
  }

  async function generateFromCurated(c: CuratedCourse) {
    if (generating) return
    toast(t('home.curatedAppliedToast', { title: c.i18n[lang].title }), { type: 'success' })
    await generateFromInput({
      sigunguCodes: c.sigunguCodes,
      range: rangeFromDuration(c.duration),
      profiles: [c.profile],
      duration: c.duration,
      pinnedIds: (c.places ?? []).map((p) => p.id),
    })
  }

  /** 숨은 경북 코스 — 한적지수 상위 시·군(최대 3곳)으로 hidden_gb 프로필 코스 생성 */
  function generateHidden(codes: number[]) {
    if (generating || codes.length === 0) return
    toast(t('home.curatedAppliedToast', { title: t('hidden.title') }), { type: 'success' })
    void generateFromInput({
      sigunguCodes: codes.slice(0, 3),
      range: rangeFromDuration('2n3d'),
      profiles: ['hidden_gb'],
      duration: '2n3d',
    })
  }

  // 테마 서비스에서 진입 — ?curated=<큐레이션 id> 또는 ?gen=<프로필>[&sigungu=11,2] 를 받아 즉시 코스를 만든다.
  // 파라미터는 한 번 소비하고 지운다. 같은 쿼리를 두 번 처리하지 않도록 모듈 변수로 가드한다
  // (StrictMode 의 effect 이중 실행에서도 타이머를 취소하지 않고 한 번만 예약되게).
  useEffect(() => {
    const curatedId = sp.get('curated')
    const gen = sp.get('gen') as CourseProfile | null
    if (!curatedId && !gen) return
    const key = sp.toString()
    if (consumedAutoGen === key) return
    consumedAutoGen = key
    const codes = (sp.get('sigungu') ?? '')
      .split(',')
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0)
    const next = new URLSearchParams(sp)
    next.delete('curated')
    next.delete('gen')
    next.delete('sigungu')
    setSp(next, { replace: true })
    // 렌더 직후 다음 틱에 시작 — 생성은 여러 setState 를 동반하므로 effect 본문에서 동기 호출하지 않는다.
    window.setTimeout(() => {
      if (curatedId) {
        // 스토어에서 직접 읽는다 — 이 effect 는 마운트 1회라 서버 코스가 뒤늦게 들어오면 클로저가 낡는다.
        const c = useContent.getState().curated.find((x) => x.id === curatedId)
        if (c) void generateFromCurated(c)
        return
      }
      if (gen && PROFILES.includes(gen)) {
        toast(t('home.curatedAppliedToast', { title: PROFILE_LABELS[gen][lang] }), { type: 'success' })
        void generateFromInput({
          sigunguCodes: codes,
          range: rangeFromDuration('1n2d'),
          profiles: [gen],
          duration: '1n2d',
        })
      }
    }, 0)
    // 마운트 시 1회 소비 — 이후 sp 변화(파라미터 삭제)로 재실행돼도 위 가드에서 걸러진다.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /** 빌더 모달의 '코스 생성' — 모달에서 고른 값으로 생성 */
  async function generateFromBuilder() {
    await generateFromInput({
      sigunguCodes: selectedSigungus,
      range,
      profiles,
      duration,
      companions,
    })
  }

  return (
    <div className={builder ? 'page khs-page' : 'page khs'}>
      {builder && (
        <>
          <TopBar back title={t('home.builderTitleNew')} />
          <KhsPageHeader title={t('home.builderTitleNew')} trail={[{ label: t('home.builderTitleNew') }]} />
        </>
      )}
      {!builder && <OnboardingTour />}

      {/* ═══════ PC(≥1024px) — digital.khs.go.kr 레이아웃 클론 ═══════
         모바일에서는 CSS 로 숨고, 아래 기존 홈이 그대로 뜬다. */}
      {!builder && (
        <KhsDesktopHome
          lang={lang}
          festivals={showcaseFestivals}
          generating={generating}
          onCurated={(c) => void generateFromCurated(c)}
          onHidden={generateHidden}
          onSearch={(sel) => void generateFromInput(sel)}
        />
      )}

      {/* ═══════ DIRECT BUILDER — 전용 화면(/builder). 홈의 '코스 만들기' 버튼에서 온다 ═══════
         Cursor 디자인: cream canvas 위의 흰 카드 + hairline-only. drop-shadow 없음. */}
      {builder && (
        <div className="page-body khs-page__body khs-page__body--single">
          <div className="home__modal home__modal--page">

            {/* ── Header — eyebrow + title + tight subtitle ── */}
            <header className="home__modal-header">
              <div className="home__modal-header-text">
                <p className="eyebrow">{t('home.builderEyebrow')}</p>
                <p className="home__modal-subtitle">
                  {t('home.builderSubtitleNew')}
                </p>
              </div>
              <div className="home__modal-actions">
                <button
                  type="button"
                  onClick={resetBuilder}
                  className="home__modal-reset"
                >
                  <RefreshIcon aria-hidden width={14} height={14} />
                  {t('home.builderReset')}
                </button>
                <button
                  type="button"
                  onClick={() => nav('/')}
                  aria-label={t('common.close')}
                  className="home__modal-close"
                >
                  <CloseIcon width={16} height={16} />
                </button>
              </div>
            </header>

            {/* ── Body — 3-step picker ── */}
            <div className="home__modal-body">

              {/* Step 01 — 지역 */}
              <section>
                <header className="home__step-head">
                  <span className="home__step-num">01</span>
                  <label className="eyebrow">{t('home.pickRegion')}</label>
                </header>
                <div className="home__region-chips">
                  {SIGUNGUS.map((sg) => {
                    const active = selectedSigungus.includes(sg.code)
                    return (
                      <button
                        key={sg.code}
                        type="button"
                        onClick={() => toggleSigungu(sg.code)}
                        className={clsx('chip', active && 'chip-active')}
                      >
                        {sg[lang as 'ko' | 'en' | 'ja' | 'zh']}
                      </button>
                    )
                  })}
                </div>
              </section>

              {/* Step 02 + 03 — 기간 / 유형 (데스크탑 2-up) */}
              <div className="home__step-grid">

                {/* Step 02 — 기간 */}
                <section>
                  <header className="home__step-head">
                    <span className="home__step-num">02</span>
                    <label className="eyebrow">{t('home.pickDuration')}</label>
                  </header>
                  <div className="home__date-grid">
                    <label className="home__date-field">
                      <span className="home__date-label">{t('home.dateStart')}</span>
                      <input
                        type="date"
                        className="input home__date-input"
                        value={range.start}
                        min={todayPlusYmd(0)}
                        max={range.end}
                        onChange={(e) => {
                          const start = e.target.value
                          setRange({ start, end: range.end < start ? start : range.end })
                        }}
                      />
                    </label>
                    <label className="home__date-field">
                      <span className="home__date-label">{t('home.dateEnd')}</span>
                      <input
                        type="date"
                        className="input home__date-input"
                        value={range.end}
                        min={range.start}
                        onChange={(e) => {
                          const end = e.target.value
                          setRange({ start: range.start > end ? end : range.start, end })
                        }}
                      />
                    </label>
                  </div>
                  <p className="home__duration-note">
                    {t(`duration.${duration === '1n2d' ? 'n1d2' : duration === '2n3d' ? 'n2d3' : duration}`)}
                    {duration === 'custom' &&
                      isValidRange(range) &&
                      ` · ${t('duration.nightsDays', { n: rangeNights(range), m: rangeNights(range) + 1 })}`}
                  </p>
                </section>

                {/* Step 03 — 유형 */}
                <section>
                  <header className="home__step-head">
                    <span className="home__step-num">03</span>
                    <label className="eyebrow">{t('home.pickProfile')}</label>
                  </header>
                  <p className="home__profile-hint">{t('home.pickProfileHintMulti')}</p>
                  <div className="home__profile-grid">
                    {PROFILES.map((p) => {
                      const active = profiles.includes(p)
                      return (
                        <button
                          key={p}
                          type="button"
                          onClick={() => toggleProfile(p)}
                          className={clsx(
                            'home__profile-btn',
                            active ? 'home__profile-btn--active' : 'home__profile-btn--idle',
                          )}
                        >
                          {PROFILE_LABELS[p][lang]}
                        </button>
                      )
                    })}
                  </div>
                </section>
              </div>

              {/* Step 04 — 동반자. 챗봇에만 있던 단계라 데스크톱에서는 무장애·반려동물
                 조건을 고를 수 없었다. 선택지·라벨은 챗봇과 같은 상수를 쓴다. */}
              <section>
                <header className="home__step-head">
                  <span className="home__step-num">04</span>
                  <label className="eyebrow">{t('home.chatbot.steps.companion')}</label>
                </header>
                <p className="home__profile-hint">{t('home.chatbot.companionHint')}</p>
                <div className="home__profile-grid">
                  {COMPANIONS.map((c) => {
                    const active = companions.includes(c.id)
                    return (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => toggleCompanion(c.id)}
                        className={clsx(
                          'home__profile-btn',
                          active ? 'home__profile-btn--active' : 'home__profile-btn--idle',
                        )}
                      >
                        {t(`home.chatbot.companions.${c.key}`)}
                      </button>
                    )
                  })}
                </div>
              </section>

              {/* Smart hints — KTX 거점·날씨·5일장 */}
              <div className="home__hints">
                <SmartHints sigunguCodes={selectedSigungus} startDate={range?.start} />
              </div>

              {/* Agent timeline — 생성 중에만 */}
              {generating && (
                <div className="surface-pane">
                  <p className="home__timeline-label">{t('home.builderTimeline')}</p>
                  <div className="home__timeline-pills">
                    {STAGES.map((s, i) => (
                      <span
                        key={s.key}
                        className={clsx(
                          s.pill,
                          'home__pill',
                          i > stage && 'home__pill--dim',
                        )}
                      >
                        {t(`timeline.${s.key}`)}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* ── Footer — sticky summary + primary CTA ── */}
            <footer
              className="home__modal-footer"
              style={{ paddingBottom: 'max(env(safe-area-inset-bottom), 1rem)' }}
            >
              <div className="home__footer-text">
                <p className="home__footer-eyebrow">{t('home.sticky.eyebrow')}</p>
                <p className="home__footer-summary">{summary}</p>
              </div>
              <button
                type="button"
                onClick={() => void generateFromBuilder()}
                disabled={generating}
                className="btn-primary home__generate-btn"
              >
                {generating ? t('course.generating') : t('home.sticky.generate')}
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* ═══════ Generating overlay — 코스 생성 중 단계 노출 (빌더 모달 밖에서 호출될 때만) ═══════ */}
      {generating && !builder && (
        <div
          role="status"
          aria-live="polite"
          className="home__overlay"
        >
          <div className="surface-pane home__overlay-pane">
            <div className="home__overlay-head">
              <span className="home__overlay-label">
                {t('home.builderTimeline')}
              </span>
            </div>
            <div className="home__overlay-pills">
              {STAGES.map((s, i) => (
                <span
                  key={s.key}
                  className={clsx(
                    s.pill,
                    'home__pill',
                    i > stage && 'home__pill--dim',
                  )}
                >
                  {t(`timeline.${s.key}`)}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function buildSummary({
  selectedSigungus,
  duration,
  profiles,
  lang,
  t,
}: {
  selectedSigungus: number[]
  duration: TripDuration
  profiles: CourseProfile[]
  lang: Lang
  t: (k: string, v?: Record<string, unknown>) => string
}): string {
  const parts: string[] = []
  if (selectedSigungus.length > 0) {
    const names = selectedSigungus
      .slice(0, 2)
      .map((c) => findSigungu(c)?.[lang as 'ko' | 'en' | 'ja' | 'zh'])
      .filter(Boolean)
      .join(' · ')
    const more = selectedSigungus.length > 2 ? ` +${selectedSigungus.length - 2}` : ''
    parts.push(`${names}${more}`)
  } else {
    parts.push(t('home.sticky.autoBase'))
  }
  const durKeyShort = duration === '1n2d' ? 'n1d2' : duration === '2n3d' ? 'n2d3' : duration
  parts.push(t(`duration.${durKeyShort}`))
  if (profiles.length > 0) {
    const labels = profiles.slice(0, 2).map((p) => PROFILE_LABELS[p][lang])
    const tail = profiles.length > 2 ? ` +${profiles.length - 2}` : ''
    parts.push(labels.join(' · ') + tail)
  }
  return parts.join(' · ')
}

function todayPlusYmd(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  // 로컬(KST) 기준 — toISOString()은 UTC라 자정~09시 사이 하루가 어긋난다.
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${d.getFullYear()}-${m}-${day}`
}

function defaultRange(): DateRange {
  return { start: todayPlusYmd(0), end: todayPlusYmd(1) }
}

function rangeNights(r: DateRange): number {
  const a = new Date(r.start)
  const b = new Date(r.end)
  const ms = b.getTime() - a.getTime()
  return Math.max(0, Math.round(ms / 86400000))
}

/** 시·군별 순위 목록을 번갈아 합친다 — 여러 거점일 때 한 시·군이 상위를 독차지하지 않게. */
function interleave(lists: string[][]): string[] {
  const out: string[] = []
  for (let i = 0; lists.some((l) => i < l.length); i++) for (const l of lists) if (i < l.length) out.push(l[i])
  return out
}

/** date input 을 Delete 로 비우면 value='' — NaN 박 표시·Invalid Date 전파를 막는다. */
function isValidRange(r: DateRange | undefined): r is DateRange {
  return (
    !!r?.start &&
    !!r.end &&
    !Number.isNaN(new Date(r.start).getTime()) &&
    !Number.isNaN(new Date(r.end).getTime())
  )
}

function durationFromRange(r: DateRange): TripDuration {
  const n = rangeNights(r)
  if (n === 0) return 'day'
  if (n === 1) return '1n2d'
  if (n === 2) return '2n3d'
  return 'custom'
}

function rangeFromDuration(d: TripDuration): DateRange {
  if (d === 'custom') return { start: todayPlusYmd(0), end: todayPlusYmd(3) }
  const nights = d === 'day' ? 0 : d === '1n2d' ? 1 : 2
  return { start: todayPlusYmd(0), end: todayPlusYmd(nights) }
}

/** 프로필별 시그니처 카테고리 — 후보 풀 보강 검색 대상. quota 기본 5종에 더한다. */
const PROFILE_SIGNATURE: Record<CourseProfile, CategoryId[]> = {
  known_gb: ['attraction'],
  hanok_emotion: ['hanok', 'seowon'],
  temple_healing: ['temple'],
  experience_focus: ['experience'],
  festival_link: ['market'],
  hidden_gb: ['trail'],
}

/**
 * 코스 후보 보강용 카테고리 — buildQuotas 가 항상 자리를 두는 5종 + 프로필 시그니처 + 동반자 quota(trail 등).
 * 여기 없는 카테고리는 일반 검색 100건에서 걸리는 만큼만 후보가 된다.
 */
function candidateCategories(profiles: CourseProfile[], companions: Companion[]): CategoryId[] {
  const set = new Set<CategoryId>(['hanok', 'seowon', 'temple', 'experience', 'market'])
  for (const p of profiles) for (const c of PROFILE_SIGNATURE[p]) set.add(c)
  if (companions.some((c) => c === 'pet' || c === 'solo' || c === 'couple')) set.add('trail')
  return [...set]
}

function suggestSigungu(profiles: CourseProfile[]): number[] {
  if (profiles.includes('hidden_gb')) return [21, 8]
  if (profiles.includes('festival_link')) return [11, 3]
  if (profiles.includes('temple_healing')) return [2, 14]
  // known_gb/한옥/체험/빈 — 안동·경주 두 거점으로 유명 장소 범위 확보
  return [11, 2]
}

function toYmdLocal(d: Date): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}${m}${day}`
}

function festivalStatus(
  f: { eventStartDate: string; eventEndDate: string },
  today: string,
): 'ongoing' | 'upcoming' | 'ended' {
  if (f.eventEndDate < today) return 'ended'
  if (f.eventStartDate > today) return 'upcoming'
  return 'ongoing'
}
