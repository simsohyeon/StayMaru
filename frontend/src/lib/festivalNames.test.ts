import { describe, expect, it } from 'vitest'
import { SNAPSHOT_FESTIVALS } from '@/test/fixtures/gbSnapshot'
import { festivalNameKey, parseTranslatedTitle, MANUAL_FESTIVAL_NAMES, translatedFestivalName } from './festivalStd'

// 제목은 2026-12-04 외국어 관광정보 축제 목록의 실제 응답.
describe('parseTranslatedTitle', () => {
  it('"번역명 (한국어 공식명)" 을 나눈다 — 반각·전각 괄호 모두', () => {
    expect(parseTranslatedTitle('Andong Maskdance Festival (안동국제탈춤페스티벌)')).toEqual({ translated: 'Andong Maskdance Festival', korean: '안동국제탈춤페스티벌' })
    expect(parseTranslatedTitle('奉化マツタケ祭り（봉화송이축제）')).toEqual({ translated: '奉化マツタケ祭り', korean: '봉화송이축제' })
    expect(parseTranslatedTitle('Infinity Flying(인피니티 플라잉)')?.translated).toBe('Infinity Flying')
  })
  it('공식명 안에 괄호가 또 있어도 된다', () => {
    expect(parseTranslatedTitle('浦项10味夜市节（포항 10미(味) 야장축제）')).toEqual({ translated: '浦项10味夜市节', korean: '포항 10미(味) 야장축제' })
  })
  it('한글 괄호가 없으면 번역 없음', () => {
    expect(parseTranslatedTitle('봉화송이축제')).toBeNull()
    expect(parseTranslatedTitle('Some Festival (2026)')).toBeNull()
  })
})

describe('festivalNameKey', () => {
  it('표기 차이(공백·따옴표·괄호 속 한자·연도·회차)를 같은 키로 본다', () => {
    expect(festivalNameKey('호미곶 한민족 해맞이축전')).toBe(festivalNameKey('호미곶한민족해맞이축전'))
    expect(festivalNameKey('안동 국가유산 야행 "월영야행"')).toBe(festivalNameKey('안동 국가유산 야행 월영야행'))
    expect(festivalNameKey('포항 10미（味）야장축제')).toBe(festivalNameKey('포항 10미 야장축제'))
    expect(festivalNameKey('2026 봉화송이축제')).toBe(festivalNameKey('봉화송이축제'))
  })
  it('다른 축제는 다른 키', () => {
    expect(festivalNameKey('봉화송이축제')).not.toBe(festivalNameKey('봉화은어축제'))
  })
})

describe('직접 채운 축제 번역명', () => {
  it('세 언어가 모두 차 있고 번역명에 한글이 없다', () => {
    for (const names of Object.values(MANUAL_FESTIVAL_NAMES)) {
      for (const v of [names.en, names.ja, names.zh]) {
        expect(v.trim().length).toBeGreaterThan(0)
        expect(/[가-힣]/.test(v)).toBe(false)
      }
    }
    expect(MANUAL_FESTIVAL_NAMES[festivalNameKey('한겨울 분천 산타마을 축제')]?.en).toBe('Buncheon Santa Village Winter Festival')
  })

  it('연도·회차가 붙은 실제 공식명으로도 찾는다', () => {
    expect(MANUAL_FESTIVAL_NAMES[festivalNameKey('제29회 영덕대게축제')]?.en).toBe('Yeongdeok Snow Crab Festival')
    expect(MANUAL_FESTIVAL_NAMES[festivalNameKey('2026 제2회 청년의 날 행사')]?.ja).toBe('青年の日イベント')
    expect(MANUAL_FESTIVAL_NAMES[festivalNameKey('제14회영천와인페스타(합동)')]?.zh).toBe('永川葡萄酒节')
  })

it('스냅샷의 경북 축제 84건이 전부 세 언어 번역명을 얻고, 한국어 화면에서는 얻지 않는다', () => {
    for (const f of SNAPSHOT_FESTIVALS) {
      for (const lang of ['en', 'ja', 'zh']) expect(translatedFestivalName(f.name, lang), f.name).toBeTruthy()
      expect(translatedFestivalName(f.name, 'ko')).toBeUndefined()
    }
  })
})
