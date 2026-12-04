-- 쉼마루 시군별 방문자 통계 — 상세 컬럼 추가. Supabase 대시보드 > SQL Editor 에 붙여넣고 실행하세요.
--
-- '지금 경북'(/insights)의 주말·평일 비교, 외국인 방문, 지난달·작년 같은 달 비교에 쓴다.
-- 전부 같은 데이터랩 응답(DataLabService/locgoRegnVisitrDDList)에서 나오는 실제 수치다.
-- 이 마이그레이션을 돌리기 전에도 적재(api/sync-visits.ts)는 방문자 수만으로 계속 동작한다.

alter table public.region_visits
  add column if not exists foreign_visitors   bigint,  -- 외국인(3) 합계, 대표 주간
  add column if not exists weekend_avg        bigint,  -- 같은 주간 토·일 하루 평균 (외지인+외국인)
  add column if not exists weekday_avg        bigint,  -- 같은 주간 월~금 하루 평균
  add column if not exists prev_visitors      bigint,  -- 직전 달 같은 주간 합계
  add column if not exists last_year_visitors bigint;  -- 작년, 적재 시점과 같은 달의 같은 주간 합계
