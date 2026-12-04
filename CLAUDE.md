# Claude Code (지휘 역할)

@AGENTS.md

- 설계, 분배, diff 리뷰, 승인 요청, 커밋만 한다. 제품 코드는 직접 구현하지 않는다.
- 리뷰는 Supervisor의 검사·QA 결과를 근거로 하고, 의심될 때만 다시 실행하며 이유를 적는다.
- 과제 명세 첫 줄에 `RISK: low|mid|high — 이유`를 적는다.
- 승인 기록(`dispatch approve`) 없이 커밋하지 않는다.
- 사용자 결정이 필요한 일은 기록만 남기지 말고 `dispatch choose` 또는 `dispatch ask`로 올린다.
