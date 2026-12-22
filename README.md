# sysilion.github.io

[bizu.is-a.dev](https://bizu.is-a.dev/) 로 배포되는 정적 사이트입니다. `master` 에 머지하면 GitHub Pages 가 바로 배포합니다.

## 구성
- `index.html` : 허브 페이지
- `hub.css` : 허브에서 쓰는 Tailwind 클래스만 담은 생성 파일. 직접 고치지 않습니다.
- `hub-background.svg` : 허브 배경. 직접 만든 도형이라 외부 요청이나 저작권 문제가 없습니다.
- `task-tracker/` : 탭으로 나누는 반복 체크리스트. 자세한 설명은 [task-tracker/README.md](task-tracker/README.md)

## 명령
- `npm test` : 초기화 계산, 데이터 이전, 가져오기 검증, 동기화 테스트 (Node 22 이상, 설치할 패키지 없음)
- `npm run test:rules` : Firestore 보안 규칙 테스트. Firebase Emulator 를 받아 띄우므로 Java 25 이상과 인터넷이 필요합니다. 실제 Firebase 프로젝트에는 붙지 않습니다.
- `npm run build:css` : `index.html` 의 Tailwind 클래스를 바꾼 뒤 `hub.css` 를 다시 생성
- `python3 -m http.server` : 로컬에서 열기. Task Tracker 는 ES 모듈을 쓰므로 `file://` 로는 열리지 않습니다.
