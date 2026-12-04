# 3-에이전트 운영 규칙

## 1. 역할
- Claude Code: 구조 결정, 과제 분배, diff 리뷰, 승인 요청, 커밋.
- Codex: 기능 구현과 개편. 재현 시험을 먼저 만든다.
- Antigravity(AGY): 실제 동작·화면 1차 검증, QA 스크립트, 증거 수집. diff 리뷰는 하지 않는다.

## 2. 흐름
명세 → 구현 → 스크립트 검사 → AGY 1차 검증 → 리뷰 → 승인 → 커밋.
결함이나 반려는 재작업으로 돌리고, 2회를 넘으면 사용자에게 묻는다.

## 3. 소유권과 병렬
- 한 영역은 한 번에 한 담당만 수정한다.
- `locks/`에 잠금이 있으면 해당 구현자만 자기 `owns`를 수정한다.
- 범위가 겹치지 않는 과제만 병렬 실행한다. 보안 핵심 파일, 규칙 문서, 운영 Supervisor 과제는 단독 실행한다.

## 4. 승인
- 자동 승인: 검사 PASS, 검증 단계가 있으면 AGY PASS, 리뷰 Critical0/Important0, 파일 해시 불변.
- 자동 승인 금지: 보안 핵심 파일(`supervisor-poc/queue.mjs`의 `SECURITY_FILES`), 운영 Supervisor 파일, RISK high·미표시, 직접 작업, QA 생략.
- 사용자 확인: 배포·외부 노출, 파괴 작업, CLI·훅·권한·전역 설정 변경, 프로젝트 폴더 밖 작업, 새 규칙.

## 5. 자기 수정
Supervisor·감사 코드는 `supervisor-poc/next/`에서만 수정한다. 운영본 교체는 사용자 승인 후에 한다.

## 6. QA 판정
- 검증 지시에는 항목마다 측정값과 기준을 적는다. '정상 표시' 같은 판단어만 쓰지 않는다.
- 측정값이나 파일 증거가 없는 항목은 FAIL이다.
- QA가 끝나지 않으면 지휘 에이전트가 대신 검증하지 않고 사용자 선택을 따른다.

## 7. 실패 태그
재작업·실패 기록은 하나의 태그로 시작한다: `spec-gap`, `selector-regression`, `outside-owns`, `test-fail`, `review-defect`, `qa-fail`, `timeout`, `permission`, `flaky-check`, `agent-error`, `env`.

## 8. 역할 감사
`node supervisor-poc/audit.mjs [--force|--facts-only]`. 지휘 에이전트도 감사 대상이며, 검증 에이전트 항목은 기계 검사만 근거로 삼는다.
