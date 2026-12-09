import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { RealtimeChannel } from '@supabase/supabase-js'
import type { CollabContributor, Course } from '@/types/domain'
import { getSupabase, peekSupabase, isCollabConfigured, type SharedCourseRow } from '@/lib/supabase'
import { rebaseCourse } from '@/lib/courseEngine'
import { MAX_SAVED, useCourses } from '@/stores/courses'
import { askConfirm } from '@/stores/confirm'

/**
 * 코스 실시간 협업 스토어 — 로그인 없이 "코스 키(방 코드)" 하나로 친구와 같은 코스를 CRUD.
 * 정체성(me)만 localStorage 에 영구 저장하고 방 연결은 휘발성이다.
 * 버전은 서버 행의 값 하나만 믿는다 — 쓰기는 "내가 아는 버전일 때만" 조건부로 하고(낙관적 잠금),
 * 누가 먼저 썼으면 최신본을 받아 내 변경분만 다시 얹는다(rebaseCourse). 받은 변경은 그대로 따른다.
 * (예전엔 각자 버전을 따로 세어 상대 변경을 '지난 것'으로 버렸고, 합집합 병합이라 삭제가 되살아났다.)
 * env 미설정이면 createRoom/joinRoom 이 'unconfigured' 를 반환해 URL 링크 공유로 폴백한다.
 */

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789' // 혼동 문자(I,L,O,0,1) 제외
const CONTRIB_COLORS = [
  '#3d8b81', '#0e7490', '#4d7c0f', '#7c3aed', '#be123c', '#0369a1', '#a16207', '#15803d',
]

function randomCode(): string {
  const bytes = new Uint8Array(5)
  crypto.getRandomValues(bytes)
  let s = ''
  for (let i = 0; i < 5; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
  return `GB-${s}`
}

function randomId(): string {
  const bytes = new Uint8Array(8)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 코드 정규화 — 사용자가 소문자/공백/접두 누락으로 붙여넣어도 받아준다. */
export function normalizeCode(raw: string): string {
  const cleaned = raw.trim().toUpperCase().replace(/\s+/g, '')
  const body = cleaned.replace(/^GB-?/, '')
  return `GB-${body}`
}

export type CollabStatus = 'idle' | 'connecting' | 'live' | 'error'
export type CollabResult = 'ok' | 'unconfigured' | 'not-found' | 'error'

interface CollabState {
  /** 익명 정체성 — 영구 저장 */
  me: CollabContributor
  /** 현재 연결된 방 코드(코스 키). null 이면 비공유. */
  code: string | null
  status: CollabStatus
  /** 현재 방에 접속 중인 기여자 이름들(presence) */
  peers: string[]
  /** 마지막으로 알고 있는 서버 버전 — LWW 비교용 */
  version: number

  setNickname: (name: string) => void
  /** 새 방 생성 — 코스를 서버에 올리고 코드를 반환. 코스에 collabCode/contributor 를 심는다. */
  /** saved=false 면 방은 만들어졌지만 내 여행 저장 한도에 걸려 개인 저장은 되지 않았다. */
  createRoom: (course: Course) => Promise<{ result: CollabResult; code?: string; saved?: boolean }>
  /** 기존 방 참여 — 서버 코스를 받아 current 로 세팅. */
  joinRoom: (code: string) => Promise<CollabResult>
  /** 현재 코스를 서버에 반영(디바운스). 협업 중이 아니면 no-op. */
  publish: (course: Course) => void
  /** 방 나가기 — 구독 해제. 로컬 코스는 유지. */
  leaveRoom: () => void
}

// 모듈 스코프 — 채널/타이머는 스토어 상태 밖에서 관리(직렬화 대상 아님).
let channel: RealtimeChannel | null = null
let pushTimer: ReturnType<typeof setTimeout> | null = null
/** 마지막으로 서버와 같았던 코스 — 내 변경분을 가려내는 기준. */
let synced: Course | null = null
/** 아직 서버에 못 올린 내 코스. 원격 변경이 먼저 오면 이걸 그 위에 다시 얹는다. */
let pending: Course | null = null

function teardownChannel() {
  if (pushTimer) {
    clearTimeout(pushTimer)
    pushTimer = null
  }
  synced = null
  pending = null
  if (channel) {
    // 채널이 있다는 건 이미 클라이언트가 생성됐다는 뜻 — 동기 peek 로 충분.
    const sb = peekSupabase()
    sb?.removeChannel(channel)
    channel = null
  }
}

export const useCollab = create<CollabState>()(
  persist(
    (set, get) => ({
      me: { id: randomId(), name: '', color: CONTRIB_COLORS[0] },
      code: null,
      status: 'idle',
      peers: [],
      version: 0,

      setNickname: (name) => {
        const next = name.trim().slice(0, 16)
        set((s) => ({ me: { ...s.me, name: next } }))
        // 방에 들어온 뒤 닉네임을 정하면 상대 화면에는 계속 '익명'으로 남았다 — 접속 표시와 기여자 목록에도 반영.
        void channel?.track({ name: next || '익명' })
        const cur = useCourses.getState().current
        const { code, me } = get()
        if (code && cur?.collabCode === code && cur.contributors?.some((c) => c.id === me.id && c.name !== next)) {
          const renamed = { ...cur, contributors: cur.contributors.map((c) => (c.id === me.id ? { ...c, name: next } : c)) }
          useCourses.getState().setCurrent(renamed)
          get().publish(renamed)
        }
      },

      createRoom: async (course) => {
        if (!isCollabConfigured()) return { result: 'unconfigured' }
        const sb = await getSupabase()
        if (!sb) return { result: 'unconfigured' }
        const me = get().me
        const code = randomCode()
        // 코스에 협업 메타 심기 — 생성자를 첫 기여자로, 기여한 장소에 addedBy 태그.
        const seeded: Course = {
          ...course,
          collabCode: code,
          contributors: [me],
          items: course.items.map((it) => ({ ...it, addedBy: it.addedBy ?? me.id })),
          updatedAt: new Date().toISOString(),
        }
        const { error } = await sb
          .from('shared_courses')
          .insert({ code, course: seeded, version: 1 })
        if (error) {
          console.error('[collab.createRoom]', error)
          return { result: 'error' }
        }
        set({ code, version: 1, status: 'connecting' })
        synced = seeded
        useCourses.getState().setCurrent(seeded)
        const saved = useCourses.getState().save(seeded)
        void subscribe(code, set, get)
        return { result: 'ok', code, saved }
      },

      joinRoom: async (rawCode) => {
        if (!isCollabConfigured()) return 'unconfigured'
        const sb = await getSupabase()
        if (!sb) return 'unconfigured'
        const code = normalizeCode(rawCode)
        const { data, error } = await sb
          .from('shared_courses')
          .select('code, course, version, updated_at')
          .eq('code', code)
          .maybeSingle<SharedCourseRow>()
        if (error) {
          console.error('[collab.joinRoom]', error)
          return 'error'
        }
        if (!data) return 'not-found'
        const me = get().me
        const remote = data.course as Course
        // 참여자를 기여자 목록에 추가(없으면). 즉시 서버 반영은 publish 로.
        const contributors = remote.contributors?.some((c) => c.id === me.id)
          ? remote.contributors
          : [...(remote.contributors ?? []), me]
        const joined: Course = { ...remote, collabCode: code, contributors }
        set({ code, version: data.version, status: 'connecting' })
        synced = { ...remote, collabCode: code }
        useCourses.getState().setCurrent(joined)
        useCourses.getState().save(joined)
        void subscribe(code, set, get)
        // 내 참여 사실을 서버에도 반영
        get().publish(joined)
        return 'ok'
      },

      publish: (course) => {
        const { code } = get()
        if (!code || !isCollabConfigured()) return
        pending = course
        if (pushTimer) clearTimeout(pushTimer)
        pushTimer = setTimeout(() => {
          pushTimer = null
          void push(code, set, get)
        }, 350)
      },

      leaveRoom: () => {
        teardownChannel()
        set({ code: null, status: 'idle', peers: [], version: 0 })
      },
    }),
    {
      name: 'shimmaru.collab.v1',
      // 정체성(me)만 영구 저장. 방 연결 상태는 휘발.
      partialize: (s) => ({ me: s.me }),
    },
  ),
)

/**
 * 서버의 새 버전을 받아들인다. 올리지 못한 내 변경(pending)이 있으면 그 위에 다시 얹어 화면에 두고,
 * 없으면 서버 코스를 그대로 따른다 — 그래야 상대의 삭제·제목·순서가 전해진다.
 */
function adopt(code: string, row: SharedCourseRow, set: (partial: Partial<CollabState>) => void) {
  const remote: Course = { ...(row.course as Course), collabCode: code }
  const next = pending && synced ? { ...rebaseCourse(synced, pending, remote), collabCode: code } : remote
  if (pending) pending = next
  synced = remote
  set({ version: row.version })
  useCourses.getState().setCurrent(next)
  useCourses.getState().save(next)
}

/** 내 변경을 서버에 올린다 — 내가 아는 버전일 때만 쓰고, 누가 먼저 썼으면 최신본 위에 다시 얹어 재시도. */
async function push(code: string, set: (partial: Partial<CollabState>) => void, get: () => CollabState) {
  const sb = await getSupabase()
  if (!sb) return
  for (let attempt = 0; attempt < 4 && pending && get().code === code; attempt++) {
    const mine = pending
    const version = get().version
    const payload: Course = { ...mine, collabCode: code, updatedAt: new Date().toISOString() }
    const { data, error } = await sb
      .from('shared_courses')
      .update({ course: payload, version: version + 1, updated_at: payload.updatedAt })
      .eq('code', code)
      .eq('version', version)
      .select('version')
    if (error) return console.error('[collab.publish]', error)
    if (data && data.length > 0) {
      // 올리는 사이 화면에서 또 고쳤으면(pending 이 바뀜) 그건 예약된 다음 전송이 맡는다.
      if (get().version === version) set({ version: version + 1 })
      synced = payload
      if (!pushTimer) pending = null
      return
    }
    // 버전이 어긋났다 = 누가 먼저 썼다. 최신본을 받아 내 변경분만 얹고 다시 쓴다.
    const { data: row } = await sb
      .from('shared_courses')
      .select('code, course, version, updated_at')
      .eq('code', code)
      .maybeSingle<SharedCourseRow>()
    if (!row) return
    if (row.version > get().version) adopt(code, row, set)
  }
}

/** Realtime 구독 — 행 변경(postgres_changes) + 접속자(presence)를 구독한다. */
async function subscribe(
  code: string,
  set: (partial: Partial<CollabState>) => void,
  get: () => CollabState,
) {
  const sb = await getSupabase()
  if (!sb) return
  teardownChannel()
  const me = get().me
  channel = sb.channel(`course:${code}`, { config: { presence: { key: me.id } } })

  channel.on(
    'postgres_changes',
    { event: '*', schema: 'public', table: 'shared_courses', filter: `code=eq.${code}` },
    (payload) => {
      const row = payload.new as SharedCourseRow | undefined
      if (!row || typeof row.version !== 'number') return
      // 내 쓰기의 에코(같은 버전)와 늦게 도착한 옛 버전은 무시.
      if (row.version <= get().version) return
      adopt(code, row, set)
    },
  )

  channel.on('presence', { event: 'sync' }, () => {
    if (!channel) return
    const state = channel.presenceState<{ name: string }>()
    const names = Object.values(state)
      .flat()
      .map((p) => p.name)
      .filter(Boolean)
    set({ peers: Array.from(new Set(names)) })
  })

  channel.subscribe((status) => {
    if (status === 'SUBSCRIBED') {
      set({ status: 'live' })
      void channel?.track({ name: get().me.name || '익명' })
    } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
      set({ status: 'error' })
    }
  })
}

/** 지금 보고 있는 방의 코스가 내 여행에 들어갔는지 — 참여 직후 한도에 걸렸는지 볼 때 쓴다. */
export function isCurrentCourseSaved(): boolean {
  const { current, saved } = useCourses.getState()
  return !!current && saved.some((c) => c.id === current.id)
}

/** 방은 만들었지만(또는 참여했지만) 내 여행 한도에 걸렸을 때의 안내. true 면 사용자가 '내 여행으로 이동'을 골랐다. */
export function askRoomSaveLimit(
  t: (k: string, o?: Record<string, unknown>) => string,
  kind: 'create' | 'join' = 'create',
): Promise<boolean> {
  return askConfirm({
    message: t(kind === 'join' ? 'collab.joinSaveLimit' : 'collab.roomSaveLimit', { max: MAX_SAVED }),
    confirmLabel: t('course.saveLimitGo'),
    cancelLabel: t('common.close'),
  })
}
