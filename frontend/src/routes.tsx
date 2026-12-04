/* eslint-disable react-refresh/only-export-components -- 라우트 매니페스트 파일: router(비컴포넌트)를 export 하며 Fast Refresh 대상이 아님 */
import { createBrowserRouter } from 'react-router-dom'
import { lazy } from 'react'
import AppShell from '@/components/AppShell'
import RouteError from '@/components/RouteError'
import Home from '@/pages/Home'

// 첫 화면(Home)과 셸은 즉시 로드해 초기 페인트를 빠르게 유지하고,
// 나머지 라우트는 코드 스플리팅으로 분리해 초기 번들 크기를 줄인다.
// 청크 로드 중에는 AppShell 의 <Suspense> 가 폴백을, 실패는 RouteError 가 처리한다.
const CourseResult = lazy(() => import('@/pages/CourseResult'))
const CourseMap = lazy(() => import('@/pages/CourseMap'))
const CourseEdit = lazy(() => import('@/pages/CourseEdit'))
const CourseShared = lazy(() => import('@/pages/CourseShared'))
const CourseJoin = lazy(() => import('@/pages/CourseJoin'))
const PlaceDetail = lazy(() => import('@/pages/PlaceDetail'))
const Explore = lazy(() => import('@/pages/Explore'))
const Festivals = lazy(() => import('@/pages/Festivals'))
const FestivalDetail = lazy(() => import('@/pages/FestivalDetail'))
const Insights = lazy(() => import('@/pages/Insights'))
const Favorites = lazy(() => import('@/pages/Favorites'))
const Settings = lazy(() => import('@/pages/Settings'))
const MyTrip = lazy(() => import('@/pages/MyTrip'))
const Themes = lazy(() => import('@/pages/Themes'))
const Admin = lazy(() => import('@/pages/Admin'))

export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppShell />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Home /> },
      // 코스 만들기 전용 화면 — 홈과 같은 생성 로직, 조건 선택 UI 만 그린다.
      { path: 'builder', element: <Home builder /> },
      { path: 'course', element: <CourseResult /> },
      { path: 'course/map', element: <CourseMap /> },
      { path: 'course/edit', element: <CourseEdit /> },
      { path: 'course/shared/:payload', element: <CourseShared /> },
      { path: 'join/:code', element: <CourseJoin /> },
      { path: 'place/:id', element: <PlaceDetail /> },
      { path: 'explore', element: <Explore /> },
      // 축제 목록 — 캘린더/지도/리스트 토글 지원. cat=festival 리다이렉트 폐기.
      { path: 'festivals', element: <Festivals /> },
      { path: 'festivals/:id', element: <FestivalDetail /> },
      // 경북 데이터 인사이트 — 데이터랩 방문자 버블 지도 + 한적 랭킹 + 연관 추천.
      { path: 'insights', element: <Insights /> },
      { path: 'my', element: <MyTrip /> },
      { path: 'favorites', element: <Favorites /> },
      // 테마 콘텐츠 — KHS themeCollection 레이아웃 클론.
      { path: 'themes', element: <Themes /> },
      // 쉼마루 Wrapped — 여행 기록 연말결산 스토리 (풀스크린).
      { path: 'settings', element: <Settings /> },
      // /admin 운영자 화면 — 라우트는 공개하되 API(api/admin.ts)가 서버에서 비밀번호로 막는다.
      // 번들은 누구나 읽을 수 있으므로 화면을 숨기는 것은 보안이 아니다 — 관문은 서버에만 둔다.
      { path: 'admin', element: <Admin /> },
      { path: 'admin/sync', element: <Admin /> },
    ],
  },
])
