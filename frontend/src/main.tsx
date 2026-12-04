import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
// KHS 시안 레이어 — index.css(@tailwind 출력) 뒤에 와야 한다.
// views-1.css 의 `@apply section-title` 이 .khs 문맥 규칙까지 복제해
// components 층에 동일 특정도로 재출력하므로, 순서로 이겨야 한다.
import './styles/khs.css'
import './styles/khs-desktop.css' // PC 전용 KHS 레이아웃 클론 (≥1024px)
import './styles/khs-page.css' // PC 전용 KHS 하위 페이지(탭 화면) 레이아웃
import './styles/khs-themes.css' // PC 전용 KHS 테마 콘텐츠 페이지
import './styles/khs-mobile.css' // 모바일(<1024px) KHS 레이아웃 — 맨 뒤에 로드
import './i18n'
import './lib/pwaInstall' // beforeinstallprompt 를 React 마운트 이전부터 캡처
import { useContent } from './stores/content'
import { useAdminSession } from './stores/adminSession'
import { useFavorites } from './stores/favorites'
import { useCourses } from './stores/courses'
import App from './App.tsx'

// 운영자가 /admin 에서 올린 테마 코스를 받아 둔다. 실패해도 기본 코스로 그리므로 기다리지 않는다.
void useContent.getState().hydrate()
// 운영자로 로그인한 적 있는 브라우저에서만 세션을 확인한다(일반 방문자는 요청을 보내지 않는다).
void useAdminSession.getState().verify()

// 탭 간 동기화 — 다른 탭에서 찜·저장 코스를 바꾸면 이 탭도 다시 읽는다.
// 없으면 탭마다 개수가 다르게 보이고, 낡은 탭에서 저장하는 순간 다른 탭의 변경을 덮어쓴다.
window.addEventListener('storage', (e) => {
  if (e.key === 'shimmaru.favorites.v1') void useFavorites.persist.rehydrate()
  // 코스는 rehydrate 대신 값만 반영 — rehydrate 는 서버 병합을 다시 돌려, 방금 지운 코스가 삭제 요청보다 먼저 되살아날 수 있다.
  if (e.key === 'shimmaru.courses.v1' && e.newValue) {
    try {
      // 목록만 맞춘다. current 는 탭마다 보고 있는 코스라 건드리지 않는다(다른 탭이 코스를 만들면 이 탭 화면이 바뀌어 버린다).
      // draft 는 비워진 경우 JSON 에서 키가 빠지므로 명시적으로 넣어야 지워진다.
      // 이벤트에 실린 값이 아니라 저장소의 지금 값을 읽는다 — 두 탭이 엇갈려 쓰면 서로 지나간 값을 주고받으며 끝없이 되쓴다.
      const { saved, recent, draft } = JSON.parse(localStorage.getItem(e.key) ?? e.newValue).state
      // 이미 같으면 쓰지 않는다 — setState 는 저장소에 다시 쓰고, current 가 탭마다 달라 두 탭이 서로를 끝없이 깨운다.
      const cur = useCourses.getState()
      if (JSON.stringify([saved, recent, draft]) !== JSON.stringify([cur.saved, cur.recent, cur.draft])) useCourses.setState({ saved, recent, draft })
    } catch {
      /* 깨진 값은 무시 */
    }
  }
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
