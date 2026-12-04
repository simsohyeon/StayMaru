import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Course } from '@/types/domain'
import { deleteCourseRemote, fetchCoursesRemote, saveCourseRemote } from '@/api/courses'

interface CoursesState {
  saved: Course[]
  recent: Course[]
  current?: Course
  /** 마지막으로 만든 미저장 코스 1건 — 기기에만 임시 보관(새로고침·재방문 시 이어보기). 저장하면 비워진다. */

  draft?: Course

  setDraft: (c: Course | undefined) => void

  /** 편집 반영 — 저장된 코스면 저장본을, 임시 보관 중이면 임시본을 갱신한다. 새로 저장하지는 않는다. */

  touch: (c: Course) => void

  /** 저장했으면 true. 이미 MAX_SAVED 건이 찼고 새 코스면 아무것도 바꾸지 않고 false — 저장한 코스를 자동으로 밀어내지 않는다. */
  save: (c: Course) => boolean
  remove: (id: string) => void
  setCurrent: (c?: Course) => void
}

export const MAX_SAVED = 50

/**
 * 저장 코스 — localStorage(persist) 가 즉시 반영되는 로컬 캐시이고, 서버(/api/courses)가 보관본이다.
 * save/remove 는 로컬에 먼저 쓰고 서버에는 비동기로 미러링한다(실패해도 화면은 그대로).
 * 앱 시작 시 서버 목록을 받아 로컬과 합치고, 서버에 없는 로컬 코스(오프라인 저장분)는 올려 보낸다.
 * 서버 저장이 비활성(DB 미설정)이면 api/courses.ts 가 null 을 돌려 예전처럼 로컬만 쓴다.
 */
export const useCourses = create<CoursesState>()(
  persist(
    (set, get) => ({
      saved: [],
      recent: [],
      current: undefined,
      draft: undefined,
      save: (c) => {
        const { saved } = get()
        if (saved.length >= MAX_SAVED && !saved.some((x) => x.id === c.id)) return false
        set((s) => ({
          saved: [c, ...s.saved.filter((x) => x.id !== c.id)],
          // 저장했으면 더는 임시 보관본이 아니다.
          draft: s.draft?.id === c.id ? undefined : s.draft,
        }))
        void saveCourseRemote(c)
        return true
      },
      remove: (id) => {
        set((s) => ({
          saved: s.saved.filter((c) => c.id !== id),
          recent: s.recent.filter((c) => c.id !== id),
          draft: s.draft?.id === id ? undefined : s.draft,
        }))
        void deleteCourseRemote(id)
      },
      setDraft: (c) => set({ draft: c }),
      touch: (c) => {
        if (get().saved.some((x) => x.id === c.id)) get().save(c)
        else if (get().draft?.id === c.id) set({ draft: c })
      },
      setCurrent: (c) =>
        set((s) => ({
          current: c,
          recent: c
            ? [c, ...s.recent.filter((x) => x.id !== c.id)].slice(0, 10)
            : s.recent,
        })),
    }),
    {
      name: 'shimmaru.courses.v1',
      onRehydrateStorage: () => () => {
        void mergeFromServer()
      },
    },
  ),
)

async function mergeFromServer(): Promise<void> {
  const remote = await fetchCoursesRemote()
  if (!remote) return
  const local = useCourses.getState().saved
  const remoteIds = new Set(remote.map((c) => c.id))
  const localOnly = local.filter((c) => !remoteIds.has(c.id))
  for (const c of localOnly) void saveCourseRemote(c)
  // 합친 결과가 상한을 넘어도 자르지 않는다 — 사용자가 저장한 코스는 직접 지울 때만 사라진다.
  useCourses.setState({ saved: [...remote, ...localOnly] })
}
