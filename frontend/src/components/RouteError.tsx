import { useRouteError, isRouteErrorResponse, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

/**
 * 라우트 단위 에러 경계. React Router 의 errorElement 로 루트에 연결한다.
 * 페이지 컴포넌트 렌더 중 throw 되거나, 코드 스플리팅 청크 로드가 실패해도(예: 배포 직후
 * 캐시된 구버전이 사라진 청크를 요청) 백지 대신 복구 가능한 화면을 보여준다.
 *
 * 청크 로드 실패는 보통 새 배포로 해시가 바뀐 경우라 "새로고침" 한 번이면 해결된다.
 */
export default function RouteError() {
  const error = useRouteError()
  const { t } = useTranslation()
  const navigate = useNavigate()

  const isChunkError =
    error instanceof Error &&
    /loading (chunk|css chunk|dynamically imported module)/i.test(error.message)

  // 없는 주소(404)는 고장이 아니다 — "일시적인 문제"·"다시 시도"로 안내하면 새로고침만 반복하게 된다.
  const isNotFound = isRouteErrorResponse(error) && error.status === 404

  const title = isNotFound ? t('error.notFoundTitle') : isChunkError ? t('error.updatedTitle') : t('error.crashedTitle')
  const desc = isNotFound ? t('error.notFoundDesc') : isChunkError ? t('error.updatedDesc') : t('error.crashedDesc')

  if (import.meta.env.DEV) {
    // 개발 중에는 원인 파악을 위해 콘솔에 원본 에러를 남긴다.
    console.error('[RouteError]', isRouteErrorResponse(error) ? error.status : error)
  }

  return (
    <div className="route-error">
      <div className="route-error__icon" aria-hidden>
        ⌓
      </div>
      <h1 className="route-error__title">{title}</h1>
      <p className="route-error__desc">{desc}</p>
      <div className="route-error__actions">
        {!isNotFound && (
          <button type="button" onClick={() => window.location.reload()} className="btn-primary">
            ↻ {t('common.retry')}
          </button>
        )}
        <button type="button" onClick={() => navigate('/')} className={isNotFound ? 'btn-primary' : 'btn-secondary'}>
          {t('common.goHome')}
        </button>
      </div>
    </div>
  )
}
