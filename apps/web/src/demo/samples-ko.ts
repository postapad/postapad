import { day, sampleId as ID, type SampleVault } from "./samples-types";

export function samplesKo(): SampleVault {
  const notes = [
    {
      id: ID(1),
      group: "",
      ageDays: 0,
      text: `---
id: ${ID(1)}
topics: [환영]
color: yellow
---
# Postapad에 오신 것을 환영합니다

노트는 평범한 마크다운이고, 이 데모에서는 입력한 내용이 저장되지 않습니다. 마음껏 써 보세요.

- **Ctrl+K**를 누르면 모든 명령을 찾을 수 있습니다.
- 이중 대괄호로 노트를 이어 보세요. 예: [[${ID(2)}|프로젝트 계획]]
- 노트를 스티커 보드에 올리고 화살표로 연결해 보세요.

## 해 보기

- [x] 이 노트 열기
- [ ] 이 체크박스 누르기
- [ ] 이 줄 아래에 아무 글이나 쓰기

[중요] 실제 앱에서는 모든 내용이 내 기기에만 남습니다.
`,
    },
    {
      id: ID(2),
      group: "업무",
      ageDays: 1,
      text: `---
id: ${ID(2)}
topics: [로드맵, 아틀라스]
due: ${day(14)}
color: blue
---
# 프로젝트 계획

아틀라스 릴리스를 **${day(14)}**까지 팀과 함께 마무리합니다. 지난 회의 내용은 [[${ID(3)}|회의록]]에 있습니다.

## 목표

- 기기 간 동기화 속도 개선
- 신규 사용자 온보딩 정리
- 편집기 오류 줄이기

## 할 일

- [x] 로드맵 초안 작성
- [x] 예산 검토
- [ ] 이전 가이드 작성 📅 ${day(3)}
- [ ] 시연 준비 📅 ${day(-2)}
- [ ] 회고 일정 잡기

## 일정

| 단계 | 담당 | 상태 |
| --- | --- | --- |
| 설계 | 민아 | 완료 |
| 개발 | 준 | 진행 중 |
| 출시 | 상우 | 예정 |

## 코드 조각

\`\`\`js
function greet(name) {
  return "안녕하세요, " + name;
}
\`\`\`

> 단순하게, 작게 내놓기.

[중요] [업무] 최종 검토 📅 ${day(14)}
`,
    },
    {
      id: ID(3),
      group: "업무",
      ageDays: 2,
      text: `---
id: ${ID(3)}
topics: [로드맵]
color: orange
---
# 회의록

[업무] 주간 회의

## 참석자

민아, 준, 상우

## 결정 사항

- 출시를 다음 스프린트로 미루기
- [ ] 팀에 요약 보내기 📅 ${day(1)}
`,
    },
    {
      id: ID(4),
      group: "개인",
      ageDays: 4,
      text: `---
id: ${ID(4)}
topics: [책]
color: green
---
# 읽을 책

[개인]

- *실용주의 프로그래머*
- *데이터 중심 애플리케이션 설계*
- [x] *리팩터링*
- [ ] *소프트웨어 설계의 철학*
`,
    },
    {
      id: ID(5),
      group: "개인",
      ageDays: 6,
      text: `---
id: ${ID(5)}
color: pink
---
# 장보기

[개인]

- [ ] 귀리 우유
- [ ] 달걀
- [ ] 시금치
- [x] 원두
`,
    },
    {
      id: ID(6),
      group: "개인",
      ageDays: 9,
      text: `---
id: ${ID(6)}
topics: [여행]
color: teal
start: ${day(20)}
---
# 여행 아이디어

봄 여행 후보: 리스본, 교토, 레이캬비크.

항공권 예매 📅 ${day(30)}
`,
    },
    {
      id: ID(7),
      group: "",
      ageDays: 12,
      text: `---
id: ${ID(7)}
color: purple
---
# 아이디어

[아이디어] 대시보드용 작은 위젯.

~~[아이디어]~~ 어두운 시작 화면 (완료)
`,
    },
    {
      id: ID(8),
      group: "",
      ageDays: 20,
      text: `---
id: ${ID(8)}
topics: [요리]
---
# 레시피 - 파스타

## 재료

- 스파게티 200 g
- 마늘 2쪽
- 올리브유, 고추 플레이크

## 순서

1. 파스타를 삶습니다.
2. 기름에 마늘을 볶습니다.
3. 함께 버무려 냅니다.
`,
    },
  ];
  const board: SampleVault["board"] = [
    [ID(1), 32, 32],
    [ID(2), 272, 32],
    [ID(3), 512, 48],
    [ID(4), 32, 224],
    [ID(5), 272, 224],
    [ID(7), 512, 240],
  ];
  return {
    notes,
    labels: [
      { name: "중요", color: "red" },
      { name: "업무", color: "blue" },
      { name: "아이디어", color: "yellow" },
      { name: "개인", color: "green" },
    ],
    welcomeId: ID(1),
    panelsId: ID(3),
    board,
  };
}
