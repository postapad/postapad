# Postapad

개발 중입니다. 초기 뼈대 단계이며 아직 사용할 수 있는 릴리스는 없습니다.

[English](README.md)

## 데스크톱 앱

Postapad는 노트를 직접 고른 폴더의 일반 Markdown 파일로 보관하는 데스크톱 앱(Windows, macOS, Linux)으로도 실행됩니다. 서명되지 않은 빌드 설치, 저장소 폴더, 데이터 위치, 연결 프로그램으로 열기, 업데이트, 삭제는 [데스크톱용 Postapad](docs/desktop/README.md)(영어)를 참고하세요.

## Git 백업

Postapad는 보관함을 GitHub 저장소에 백업할 수 있습니다. 직접 켜야 하는 기능입니다. 저장소를 연결하기 전에는 아무것도 전송되지 않으며, **동기화**를 누를 때만 동기화됩니다.

- 저장소 하나에만 접근할 수 있고 Contents 권한이 읽기/쓰기인 세분화된(fine-grained) 개인 액세스 토큰을 사용하세요.
- 비공개 저장소를 사용하세요. 공개 저장소에서는 노트, 제목, 첨부 파일, 기록을 누구나 읽을 수 있으므로 앱에 경고 막대가 표시됩니다.
- GitHub는 저장소 내용을 읽을 수 있습니다. 백업은 종단 간 암호화되지 않습니다.
- 50 MB를 넘는 파일은 커밋되지 않습니다.

자세한 내용은 [docs/GIT-SYNC.md](docs/GIT-SYNC.md)(영어)를 참고하세요.

## 개발

```
npm install
npm run typecheck
npm test
npm run build
```

## 라이선스

MIT, [LICENSE](LICENSE) 참고.
