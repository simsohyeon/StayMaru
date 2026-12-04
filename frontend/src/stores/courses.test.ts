import { beforeEach, describe, expect, it } from 'vitest'
import { MAX_SAVED, useCourses } from './courses'
import type { Course } from '@/types/domain'

const course = (id: string, title = id): Course => ({
  id, title, baseSigungus: [11], duration: '1n2d', hiddenMode: false, items: [],
  totalDistanceKm: 0, estimatedTravelMinutes: 0, createdAt: '2026-12-04T00:00:00Z', lang: 'ko',
})

describe('코스 저장 — 저장을 눌렀을 때만 내 여행에', () => {
  beforeEach(() => useCourses.setState({ saved: [course('old')], draft: undefined, current: undefined, recent: [] }))

  it('만든 코스는 임시 보관만 되고 저장 목록은 그대로다', () => {
    useCourses.getState().setCurrent(course('new'))
    useCourses.getState().setDraft(course('new'))
    expect(useCourses.getState().saved.map((c) => c.id)).toEqual(['old'])
    expect(useCourses.getState().draft?.id).toBe('new')
  })

  it('미저장 코스를 편집해도 저장되지 않고 임시본만 바뀐다', () => {
    useCourses.getState().setDraft(course('new'))
    useCourses.getState().touch(course('new', '바꾼 제목'))
    expect(useCourses.getState().saved.map((c) => c.id)).toEqual(['old'])
    expect(useCourses.getState().draft?.title).toBe('바꾼 제목')
  })

  it('저장하면 목록 맨 앞에 들어가고 임시 보관은 비워진다. 기존 저장본은 남는다', () => {
    useCourses.getState().setDraft(course('new'))
    useCourses.getState().save(course('new'))
    expect(useCourses.getState().saved.map((c) => c.id)).toEqual(['new', 'old'])
    expect(useCourses.getState().draft).toBeUndefined()
  })

  it('저장된 코스를 편집하면 저장본이 갱신된다', () => {
    useCourses.getState().touch(course('old', '수정'))
    expect(useCourses.getState().saved[0].title).toBe('수정')
  })

  it('임시 보관은 1건 — 새로 만들면 앞의 것을 대신한다', () => {
    useCourses.getState().setDraft(course('a'))
    useCourses.getState().setDraft(course('b'))
    expect(useCourses.getState().draft?.id).toBe('b')
  })

  it('상한 — 50번째는 저장되고, 51번째는 거절되며 기존 50건이 그대로다. 하나 지우면 다시 저장된다', () => {
    const ids = Array.from({ length: MAX_SAVED - 1 }, (_, i) => 'c' + i)
    useCourses.setState({ saved: ids.map((id) => course(id)) })
    expect(useCourses.getState().save(course('fiftieth'))).toBe(true)
    const full = useCourses.getState().saved.map((c) => c.id)
    expect(full).toHaveLength(MAX_SAVED)

    useCourses.getState().setDraft(course('extra'))
    expect(useCourses.getState().save(course('extra'))).toBe(false)
    expect(useCourses.getState().saved.map((c) => c.id)).toEqual(full)
    expect(useCourses.getState().draft?.id).toBe('extra')
    // 이미 저장된 코스의 갱신은 상한과 무관하다.
    expect(useCourses.getState().save(course('c0', '수정'))).toBe(true)
    expect(useCourses.getState().saved).toHaveLength(MAX_SAVED)

    useCourses.getState().remove('c1')
    expect(useCourses.getState().save(course('extra'))).toBe(true)
    expect(useCourses.getState().saved[0].id).toBe('extra')
    expect(useCourses.getState().saved).toHaveLength(MAX_SAVED)
  })
})
