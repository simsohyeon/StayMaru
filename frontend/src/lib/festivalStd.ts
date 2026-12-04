import { SIGUNGUS } from '../constants/sigungu.js'
import type { Festival, Lang } from '../types/domain.js'

/**
 * 전국문화축제표준데이터 → Festival 정규화 — 순수 함수만.
 *
 * api/standardFestival.ts 에서 분리한 이유: 서버(api/course.ts)가 같은 규칙으로 축제를 정규화해 코스 엔진에
 * 넣어야 한다. api/standardFestival.ts 는 axios·IndexedDB 캐시를 쓰는 브라우저 전용 모듈이라 서버 번들에
 * 실을 수 없다. (상대 경로 import 도 같은 이유 — 서버 번들러는 `@/` 를 모른다.)
 */

const TARGET_AREA = '경상북도'

export interface StdRow {
  fstvlNm?: string
  opar?: string
  fstvlStartDate?: string // "2026-10-02"
  fstvlEndDate?: string
  fstvlCo?: string
  mnnstNm?: string
  auspcInsttNm?: string
  suprtInsttNm?: string
  phoneNumber?: string
  homepageUrl?: string
  rdnmadr?: string
  lnmadr?: string
  latitude?: string
  longitude?: string
  referenceDate?: string
  insttCode?: string
  insttNm?: string
}

export interface StdBody {
  /** 구 포맷은 배열, 2026-09 현재 포맷은 `{ item: [...] }` 래핑 — 둘 다 받는다. */
  items?: StdRow[] | { item?: StdRow[] | StdRow }
  totalCount?: number | string
  numOfRows?: number | string
  pageNo?: number | string
}
export interface StdEnvelope {
  header?: { resultCode?: string; resultMsg?: string }
  body?: StdBody
}
/** 응답 최상위가 `response` 로 감싸인 형태와 감싸이지 않은 형태가 모두 관측된다. */
export type StdResponse = StdEnvelope & { response?: StdEnvelope }

export function pickStdRows(data: StdResponse): StdRow[] {
  const items = (data.response ?? data).body?.items
  if (!items) return []
  if (Array.isArray(items)) return items
  const v = items.item
  if (!v) return []
  return Array.isArray(v) ? v : [v]
}

/** 표준데이터 전국 행 → 경북만 골라 Festival 로 정규화 + 같은 행사 병합 */
export function normalizeStdFestivals(rows: StdRow[], lang: Lang): Festival[] {
  const mapped = rows
    .filter((r) => isGyeongbuk(r))
    .map((r) => mapStdToFestival(r, lang))
    .filter((f): f is Festival => f !== null)
  return dedupByEventSeries(mapped)
}

/**
 * 같은 행사를 1건으로 병합한다. 표준데이터는 같은 축제가 연도별·출처별로 여러 행으로 들어온다.
 * 이름이 같으면 같은 행사로 보되, 둘 다 시군구코드가 있고 서로 다를 때만 분리한다 —
 * 시군구코드가 없는 행은 동기화 출처라 같은 이름의 지자체 행과 합친다.
 * 병합 시 더 미래 일정을 유지해야 한쪽이 2025, 다른 쪽이 2026 일 때 종료된 쪽이 살아남지 않는다.
 */
export function dedupByEventSeries(items: Festival[]): Festival[] {
  const result: Festival[] = []
  for (const f of items) {
    const fName = normalizeName(f.name)
    const idx = result.findIndex(
      (g) =>
        normalizeName(g.name) === fName &&
        (g.sigunguCode === f.sigunguCode || g.sigunguCode == null || f.sigunguCode == null),
    )
    if (idx < 0) {
      result.push(f)
      continue
    }
    result[idx] = mergeSeries(result[idx], f)
  }
  return result
}

/** 같은 행사의 두 행을 병합 — 최신 일정 유지 + 누락 필드 형제에서 보강. */
function mergeSeries(a: Festival, b: Festival): Festival {
  const latest = `${b.eventStartDate}-${b.eventEndDate}` > `${a.eventStartDate}-${a.eventEndDate}` ? b : a
  const other = latest === b ? a : b
  const hasCoord = (f: Festival) => !!(f.position.lat && f.position.lng)
  return {
    ...latest,
    sigunguCode: latest.sigunguCode ?? other.sigunguCode,
    position: hasCoord(latest) ? latest.position : other.position,
    thumbnail: latest.thumbnail ?? other.thumbnail,
    homepage: latest.homepage ?? other.homepage,
    tel: latest.tel ?? other.tel,
  }
}

export function isGyeongbuk(r: StdRow): boolean {
  const inst = r.insttNm ?? ''
  const addr = r.rdnmadr ?? r.lnmadr ?? ''
  return inst.includes(TARGET_AREA) || addr.includes(TARGET_AREA)
}

export function mapStdToFestival(r: StdRow, lang: Lang): Festival | null {
  const name = r.fstvlNm?.trim()
  if (!name) return null
  const start = r.fstvlStartDate ?? ''
  const end = r.fstvlEndDate ?? start
  const ymdStart = stdDateToYmd(start)
  const ymdEnd = stdDateToYmd(end)
  if (!ymdStart) return null

  const lat = Number(r.latitude ?? '') || 0
  const lng = Number(r.longitude ?? '') || 0
  // 결정적 id — 공유 링크/캐시 안정성을 위해 시작일+이름 해시, std- prefix 로 contentid 충돌 회피.
  const id = `std-${ymdStart}-${slugify(name)}`

  return {
    id,
    contentTypeId: 15,
    category: 'festival',
    name,
    address: r.rdnmadr || r.lnmadr || r.opar || '',
    sigunguCode: guessSigunguCode(r),
    position: { lat, lng },
    thumbnail: undefined, // 표준데이터에는 이미지 필드가 없음
    overview: r.fstvlCo || undefined,
    tel: r.phoneNumber || undefined,
    homepage: normalizeHomepage(r.homepageUrl),
    sponsor: combine(r.auspcInsttNm, r.mnnstNm),
    infoCenter: r.phoneNumber || undefined,
    lang,
    eventStartDate: ymdStart,
    eventEndDate: ymdEnd || ymdStart,
  }
}

/** "2026-10-02" → "20261002". 이미 YYYYMMDD 면 그대로. */
function stdDateToYmd(s: string): string {
  if (!s) return ''
  if (/^\d{8}$/.test(s)) return s
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  return m ? `${m[1]}${m[2]}${m[3]}` : ''
}

function slugify(s: string): string {
  // contentid 자리. 한글 그대로 두고 공백·특수문자만 정리. URL 인코딩은 사용처(공유 링크 등)에서.
  return s.replace(/\s+/g, '').replace(/[^\p{L}\p{N}_-]/gu, '').slice(0, 40)
}

function normalizeHomepage(raw?: string): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  // "www.example.kr" 또는 "한글도메인.kr" 등은 https 보강
  // 표준데이터에 "https/bhftf.or.kr", "http//x.kr" 처럼 스킴이 깨져 들어오는 건이 있어 떼어 내고 다시 붙인다.
  return `https://${trimmed.replace(/^https?[:/]+/i, '')}`
}

function combine(a?: string, b?: string): string | undefined {
  const out = [a, b].filter((s): s is string => !!s && s.trim().length > 0)
  if (out.length === 0) return undefined
  return Array.from(new Set(out)).join(' / ')
}

/**
 * insttNm("경상북도 안동시") → sigunguCode(11).
 * SIGUNGUS 의 ko 명을 우선 매칭. 못 찾으면 undefined (지도 핀 없이 리스트에만).
 */
function guessSigunguCode(r: StdRow): number | undefined {
  const inst = r.insttNm ?? ''
  // "경상북도 안동시" 에서 시군구 추출
  const m = inst.match(/경상북도\s+(\S+)/)
  const key = (m?.[1] ?? '').trim()
  if (!key) return undefined
  // 정확 일치 → 부분 일치 순으로
  const exact = SIGUNGUS.find((s) => s.ko === key)
  if (exact) return exact.code
  const partial = SIGUNGUS.find((s) => key.includes(s.ko) || s.ko.includes(key))
  return partial?.code
}

/**
 * 머지 — TourAPI 결과를 우선하고, 표준데이터 중 같은 행사로 추정되는 항목은 제외.
 * dedup 키: 이름 정규화 + 시작 연월(YYYYMM). 표준데이터의 "2026 안동국제탈춤페스티벌" 과
 * TourAPI 의 "안동국제탈춤페스티벌" 을 같은 행사로 묶기 위해 숫자/제N회 prefix 를 제거한다.
 */
export function mergeFestivals(primary: Festival[], extra: Festival[]): Festival[] {
  const keyOf = (f: Festival) =>
    `${normalizeName(f.name)}::${f.eventStartDate.slice(0, 6)}`
  const seen = new Set(primary.map(keyOf))
  const dedup = extra.filter((f) => !seen.has(keyOf(f)))
  return [...primary, ...dedup]
}

/**
 * 외국어 관광정보의 축제 제목 "Andong Maskdance Festival (안동국제탈춤페스티벌)" → 번역명과 한국어 공식명.
 * 괄호는 반각·전각 모두, 공식명 안에 괄호가 또 있어도 된다("포항 10미(味) 야장축제"). 한글 괄호가 없으면 null.
 */
export function parseTranslatedTitle(title: string): { translated: string; korean: string } | null {
  const m = title.trim().match(/^(.+?)\s*[(（](.*[가-힣].*)[)）]$/)
  if (!m) return null
  const translated = m[1].trim()
  return translated && !/[가-힣]/.test(translated) ? { translated, korean: m[2].trim() } : null
}

/** 축제명 대조 키 — 연도·회차·공백·문장부호·괄호 속 한자를 걷어 낸다. "포항 10미(味) 야장축제" = "포항 10미 야장축제". */
export function festivalNameKey(name: string): string {
  return normalizeName(name.replace(/[(（][^)）]*[)）]/g, '')).replace(/[^\p{L}\p{N}]/gu, '')
}

export function normalizeName(name: string): string {
  return name
    .replace(/^\d{4}\s*/g, '') // "2026 안동..." → "안동..."
    .replace(/^제\s*\d+\s*회\s*/g, '') // "제7회 의성..." → "의성..."
    .replace(/\s+/g, '')
    .toLowerCase()
}

/** 매칭 호출용 — "2026 안동국제탈춤페스티벌" → "안동국제탈춤페스티벌". 공백은 살린다. */
export function stripYearPrefix(name: string): string {
  return name
    .replace(/^\d{4}\s*/g, '')
    .replace(/^제\s*\d+\s*회\s*/g, '')
    .trim()
}

/**
 * 외국어 관광정보에 등록되지 않은 축제의 번역명 — 직접 채운 표. [한국어 공식명, en, ja, zh].
 * 공식 외국어 명칭(관광정보 API)이 있으면 그쪽이 먼저고, 여기는 그 다음이다. 표에 없는 축제는 한국어 공식명만 보인다.
 * 한국어 이름은 연도·회차 없이 적는다(대조 키가 걷어 낸다) — 해가 바뀌어도 그대로 맞는다.
 */
const MANUAL_FESTIVAL_ROWS: [string, string, string, string][] = [
  // 관광정보 API 의 공식 외국어 명칭(2026-12-04 응답 그대로) — 찜 목록처럼 API 를 부르지 않는 화면에서도 같은 이름을 쓰기 위해 옮겨 둔다.
  ["호미곶한민족해맞이축전", "Homigot Sunrise Festival", "虎尾岬韓民族日の出祭り", "虎尾串韩民族日出庆典"],
  ["포항국제불빛축제", "Pohang International Fireworks Festival", "浦項国際光祭り", "浦项国际烟火节"],
  ["청송사과축제", "Cheongsong Apple Festival", "青松リンゴ祭り", "青松苹果庆典"],
  ["구미라면축제", "Gumi Ramyun Festival", "亀尾ラーメン祭り", "龟尾方便面庆典"],
  ["김천김밥축제", "Gimcheon Gimbap Festival", "金泉キンパプフェスティバル", "金泉紫菜卷饭庆典"],
  ["경북영주 풍기인삼축제", "Yeongju Punggi Insam Festival", "栄州豊基高麗人参祭り", "荣州丰基人参节"],
  ["안동국제탈춤페스티벌", "Andong Maskdance Festival", "安東国際仮面舞フェスティバル", "安东国际假面舞节"],
  ["문경찻사발축제", "Mungyeong Chasabal Festival", "聞慶茶碗祭り", "闻庆传统茶碗节"],
  ["고령대가야축제", "Goryeong Daegaya Festival", "高霊大伽倻祭り", "高灵大伽倻节"],
  // 아래는 직접 번역.
  ["한겨울 분천 산타마을 축제", "Buncheon Santa Village Winter Festival", "真冬の汾川サンタ村祭り", "隆冬汾川圣诞老人村庆典"],
  ["중악팔공산은빛문화제", "Jungak Palgongsan Silver Light Culture Festival", "中岳八公山銀色文化祭", "中岳八公山银光文化节"],
  ["영천공설시장고객사은대잔치", "Yeongcheon Public Market Customer Appreciation Festival", "永川公設市場お客様感謝祭", "永川公设市场顾客答谢节"],
  ["금호읍가을음악회", "Geumho-eup Autumn Concert", "琴湖邑秋の音楽会", "琴湖邑秋季音乐会"],
  ["금호삼삼오오이웃대잔치", "Geumho Neighbors' Get-Together Festival", "琴湖ご近所ふれあい祭り", "琴湖邻里欢聚节"],
  ["의성슈퍼푸드마늘축제", "Uiseong Superfood Garlic Festival", "義城スーパーフードにんにく祭り", "义城超级食物大蒜节"],
  ["남대천벚꽃축제", "Namdaecheon Cherry Blossom Festival", "南大川桜祭り", "南大川樱花节"],
  ["산수유마을꽃맞이행사", "Sansuyu Village Blossom Festival", "山茱萸村花迎え祭り", "山茱萸村迎花节"],
  ["포항장기유배문화제", "Pohang Janggi Exile Culture Festival", "浦項長鬐流刑文化祭", "浦项长鬐流放文化节"],
  ["포항스틸아트페스티벌", "Pohang Steel Art Festival", "浦項スティールアートフェスティバル", "浦项钢铁艺术节"],
  ["포항국제음악제", "Pohang International Music Festival", "浦項国際音楽祭", "浦项国际音乐节"],
  ["차전장군 노국공주축제", "General Chajeon & Princess Noguk Festival", "車戦将軍・魯国公主祭り", "车战将军鲁国公主庆典"],
  ["영천보현산별빛축제", "Yeongcheon Bohyeonsan Starlight Festival", "永川普賢山星明かり祭り", "永川普贤山星光节"],
  ["해맞이행사", "New Year Sunrise Event", "初日の出イベント", "新年迎日出活动"],
  ["정월대보름시민한마당", "First Full Moon Citizens' Festival", "小正月(テボルム)市民の集い", "正月十五市民同乐会"],
  ["동부동한마음경로잔치", "Dongbu-dong Seniors' Appreciation Feast", "東部洞ハンマウム敬老の集い", "东部洞同心敬老宴"],
  ["어린이날큰잔치", "Children's Day Festival", "こどもの日大祭り", "儿童节大联欢"],
  ["영천청년의날", "Yeongcheon Youth Day", "永川青年の日", "永川青年日"],
  ["세계인의날페스티벌", "Together Day Festival", "世界人の日フェスティバル", "世界人日庆典"],
  ["경마공원개장식", "Racecourse Park Opening Ceremony", "競馬公園開場式", "赛马公园开园仪式"],
  ["영천문화예술제", "Yeongcheon Culture & Arts Festival", "永川文化芸術祭", "永川文化艺术节"],
  ["영천한방축제", "Yeongcheon Korean Medicine Festival", "永川韓方祭り", "永川韩方节"],
  ["영천별빛한우구이축제", "Yeongcheon Starlight Hanwoo BBQ Festival", "永川星明かり韓牛焼肉祭り", "永川星光韩牛烧烤节"],
  ["영천와인페스타", "Yeongcheon Wine Festa", "永川ワインフェスタ", "永川葡萄酒节"],
  ["제13회영천대마기전국승마대회및제4회영천시장배전국승마대회", "Yeongcheon Daema Cup & Yeongcheon Mayor's Cup National Equestrian Competitions", "永川大馬旗全国馬術大会・永川市長杯全国馬術大会", "永川大马旗全国马术大赛暨永川市长杯全国马术大赛"],
  ["금호읍민체육대회", "Geumho-eup Residents' Sports Day", "琴湖邑民体育大会", "琴湖邑居民运动会"],
  ["문경약돌한우축제", "Mungyeong Yakdol Hanwoo Festival", "聞慶薬石韓牛祭り", "闻庆药石韩牛节"],
  ["문경오미자축제", "Mungyeong Omija Festival", "聞慶五味子祭り", "闻庆五味子节"],
  ["영양고추 H.O.T Festival", "Yeongyang Red Pepper H.O.T Festival", "英陽唐辛子H.O.Tフェスティバル", "英阳辣椒H.O.T节"],
  ["영양산나물축제", "Yeongyang Wild Greens Festival", "英陽山菜祭り", "英阳山野菜节"],
  ["김천 캠프닉 페스티벌", "Gimcheon Campnic Festival", "金泉キャンプニックフェスティバル", "金泉露营野餐节"],
  ["연화지 벚꽃 축제", "Yeonhwaji Cherry Blossom Festival", "蓮花池桜祭り", "莲花池樱花节"],
  ["김천포도축제", "Gimcheon Grape Festival", "金泉ぶどう祭り", "金泉葡萄节"],
  ["김천황금시장 황금포차", "Gimcheon Hwanggeum Market Golden Night Stalls", "金泉黄金市場 黄金屋台", "金泉黄金市场黄金大排档"],
  ["김천황금시장 김장양념축제", "Gimcheon Hwanggeum Market Kimjang Seasoning Festival", "金泉黄金市場キムジャンヤンニョム祭り", "金泉黄金市场越冬泡菜调料节"],
  ["꼬마상인 플리마켓 & 평화 먹거리 팝업 스토어", "Little Merchants' Flea Market & Pyeonghwa Food Pop-up Store", "ちびっこ商人フリーマーケット&平和グルメポップアップストア", "小小商人跳蚤市场及平和美食快闪店"],
  ["김천부곡맛고을 축제", "Gimcheon Bugok Food Street Festival", "金泉釜谷グルメ通り祭り", "金泉釜谷美食街节"],
  ["청년의 날 행사", "Youth Day Event", "青年の日イベント", "青年日活动"],
  ["김천 전국 그래피티 페스타", "Gimcheon National Graffiti Festa", "金泉全国グラフィティフェスタ", "金泉全国涂鸦艺术节"],
  ["문경사과축제", "Mungyeong Apple Festival", "聞慶りんご祭り", "闻庆苹果节"],
  ["영덕대게축제", "Yeongdeok Snow Crab Festival", "盈徳ズワイガニ祭り", "盈德大蟹节"],
  ["영해3.18독립만세문화제", "Yeonghae March 18 Independence Movement Culture Festival", "寧海3.18独立万歳文化祭", "宁海3·18独立万岁文化节"],
  ["경산자인단오제", "Gyeongsan Jain Dano Festival", "慶山慈仁端午祭", "庆山慈仁端午祭"],
  ["경산갓바위소원성취축제", "Gyeongsan Gatbawi Wish Festival", "慶山カッパウィ願い成就祭り", "庆山冠岩祈愿节"],
  ["경산대추축제 농산물한마당", "Gyeongsan Jujube Festival & Farm Produce Fair", "慶山なつめ祭り・農産物フェア", "庆山大枣节暨农产品集市"],
  ["경산 반려문화축제", "Gyeongsan Pet Culture Festival", "慶山ペット文化祭り", "庆山宠物文化节"],
  ["용궁순대축제", "Yonggung Sundae Festival", "龍宮スンデ祭り", "龙宫血肠节"],
  ["회룡포봄꽃축제", "Hoeryongpo Spring Flower Festival", "回龍浦春の花祭り", "回龙浦春花节"],
  ["범우리 비어 페스티벌", "Beomuri Beer Festival", "ボムウリ・ビアフェスティバル", "Beomuri啤酒节"],
  ["금당야행", "Geumdang Night Walk", "金塘夜行", "金塘夜行"],
  ["삼강나루주막축제", "Samgang Ferry Tavern Festival", "三江渡し場酒幕祭り", "三江渡口酒幕节"],
  ["예천활축제", "Yecheon Archery Festival", "醴泉弓祭り", "醴泉弓箭节"],
  ["민속그네뛰기", "Folk Swing Contest", "民俗ブランコ大会", "民俗荡秋千"],
  ["달맞이축제", "Moon-Greeting Festival", "月迎え祭り", "迎月节"],
  ["태하성하신당제", "Taeha Seonghasindang Shrine Rite", "台霞聖霞神堂祭", "台霞圣霞神堂祭"],
  ["회당문화축제", "Hoedang Culture Festival", "悔堂文化祭り", "悔堂文化节"],
  ["해변가요제", "Beach Song Festival", "海辺歌謡祭", "海边歌谣节"],
  ["울릉도오징어축제", "Ulleungdo Squid Festival", "鬱陵島イカ祭り", "郁陵岛鱿鱼节"],
  ["봉화은어축제", "Bonghwa Sweetfish Festival", "奉化鮎祭り", "奉化香鱼节"],
  ["봉화송이축제", "Bonghwa Pine Mushroom Festival", "奉化マツタケ祭り", "奉化松茸节"],
  ["울진대게와 붉은대게 축제", "Uljin Snow Crab & Red Snow Crab Festival", "蔚珍ズワイガニ・紅ズワイガニ祭り", "蔚珍大蟹与红蟹节"],
  ["평해단오제", "Pyeonghae Dano Festival", "平海端午祭", "平海端午祭"],
  ["죽변항 수산물축제", "Jukbyeon Port Seafood Festival", "竹辺港水産物祭り", "竹边港水产节"],
  ["성주참외&생명문화축제", "Seongju Korean Melon & Life Culture Festival", "星州チャメ&生命文化祭り", "星州香瓜暨生命文化节"],
  ["신라문화제", "Silla Cultural Festival", "新羅文化祭", "新罗文化节"],
  ["구미푸드페스티벌", "Gumi Food Festival", "亀尾フードフェスティバル", "龟尾美食节"],
  ["영주 한국선비문화축제", "Yeongju Korean Seonbi Culture Festival", "栄州韓国ソンビ文化祭り", "荣州韩国士人文化节"],
  ["영주 소백산철쭉제", "Yeongju Sobaeksan Royal Azalea Festival", "栄州小白山ツツジ祭り", "荣州小白山杜鹃花节"],
  ["영주 시원(ONE)축제", "Yeongju Siwon (ONE) Summer Festival", "栄州シウォン(ONE)祭り", "荣州清凉(ONE)节"],
  ["영주 무섬외나무다리축제", "Yeongju Museom Single-Log Bridge Festival", "栄州ムソム一本橋祭り", "荣州水岛独木桥节"],
  ["청도반시축제", "Cheongdo Seedless Persimmon Festival", "清道盤柿祭り", "清道盘柿节"],
  ["청도세계코미디아트페스티벌", "Cheongdo World Comedy Art Festival", "清道世界コメディアートフェスティバル", "清道世界喜剧艺术节"],
  ["정월대보름민속한마당", "First Full Moon Folk Festival", "小正月(テボルム)民俗の集い", "正月十五民俗同乐会"],
  ["그때&그랬지청도유천문화거리축제", "\"Back in the Day\" Cheongdo Yucheon Culture Street Festival", "「あの頃はそうだった」清道楡川文化通り祭り", "“那时那样”清道榆川文化街节"],
  ["한여름밤의 축제", "Midsummer Night Festival", "真夏の夜の祭り", "仲夏夜庆典"],
]

/** 대조 키(festivalNameKey) → 언어별 번역명. */
export const MANUAL_FESTIVAL_NAMES: Record<string, { en: string; ja: string; zh: string }> = Object.fromEntries(
  MANUAL_FESTIVAL_ROWS.map(([ko, en, ja, zh]) => [festivalNameKey(ko), { en, ja, zh }]),
)

/** 화면 언어의 축제 번역명 — 표에 있으면 돌려준다. 한국어 화면이거나 표에 없으면 undefined(한국어 공식명만 보인다). */
export function translatedFestivalName(name: string, lang: string): string | undefined {
  return lang === 'en' || lang === 'ja' || lang === 'zh' ? MANUAL_FESTIVAL_NAMES[festivalNameKey(name)]?.[lang] : undefined
}
