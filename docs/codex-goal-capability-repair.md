# Codex Goal 기능 감지 복구

Paseo 0.15.3은 최초 Codex 버전 검사의 실패 결과도 제공자 객체에 계속 저장한다.
이 결과가 `false`이면 실제 Codex 설정의 `features.goals=true`와 관계없이 Goal 명령을 숨긴다.
플러그인의 목표 조회 성공만으로 소유 연결의 명령 지원을 판단할 수 없다.

`server/codex-goal-capabilities.ts`는 다음 조건으로 이 불일치를 보완한다.

- 성공한 버전 검사는 계속 공유하고, 실패한 검사는 30초 후 다시 확인한다.
- 기존 실패 캐시에 검사 시각이 없으면 한 번 즉시 다시 확인한다.
- 명령 조회 시 이미 연결된 Codex의 `config/read` 결과가 `features.goals === true`인 경우에만
  그 세션의 명령 노출 플래그를 복구한다.
- 연결이 없는 세션을 기능 확인을 위해 복원하지 않는다. 응답 중 연결이 교체되면 결과를 버린다.
- 목표 생성, 재개, 상태 변경, 예산 변경, 자동 메시지 전송은 수행하지 않는다.

## 동반 모듈 생성

`scripts/build-codex-goal-capability-companion.mjs`에 새 절대 출력 경로를 전달한다.
빌더는 검증한 Paseo 0.15.3 원본의 SHA256과 일치할 때만 모듈과 로더를 생성한다.
macOS의 `app.asar`를 읽으려면 Electron의 Node 실행 모드를 사용한다.

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Paseo.app/Contents/MacOS/Paseo \
  scripts/build-codex-goal-capability-companion.mjs /absolute/new/output
```

생성된 `codex-goal-capabilities-preload.cjs`의 `install()`을 기존 데몬 부트스트랩에서
제공자 모듈을 읽기 전에 호출한다. 기존 릴리스를 덮어쓰지 않고 새 릴리스를 준비하고,
통합 로더와 지문 목록을 검증한 뒤 활성 진입점을 교체한다.
빌더 자체는 실행 중인 데몬, 앱 번들, 활성 진입점을 수정하지 않는다.

검증은 `npm run typecheck`, `npm test`, `npm run test:mobile`로 수행한다.
기존 프로세스에 적용할 때는 같은 클래스를 대상으로 설치한 후 기존 소유 연결의 설정을
읽어야 한다. 강제로 플래그만 켜거나 사용자 목표를 일괄 재개하지 않는다.
