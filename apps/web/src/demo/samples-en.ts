import { day, sampleId as ID, type SampleVault } from "./samples-types";

export function samplesEn(): SampleVault {
  const notes = [
    {
      id: ID(1),
      group: "",
      ageDays: 0,
      text: `---
id: ${ID(1)}
topics: [welcome]
color: yellow
---
# Welcome to Postapad

Your notes are plain Markdown, and in this demo nothing you type is kept. Try things out.

- Press **Ctrl+K** to find any command.
- Link notes with double brackets, like [[${ID(2)}|Project plan]].
- Put notes on the sticky board and join them with arrows.

## Try it

- [x] Open this note
- [ ] Tick this box
- [ ] Write something below this line

[important] Everything stays on your device in the real app.
`,
    },
    {
      id: ID(2),
      group: "Work",
      ageDays: 1,
      text: `---
id: ${ID(2)}
topics: [roadmap, atlas]
due: ${day(14)}
color: blue
---
# Project plan

Ship the Atlas release by **${day(14)}** with the whole team aligned. Notes from the last sync are in [[${ID(3)}|Meeting notes]].

## Goals

- Faster sync across devices
- Cleaner onboarding for new users
- Fewer crashes in the editor

## Tasks

- [x] Draft the roadmap
- [x] Review the budget
- [ ] Write the migration guide 📅 ${day(3)}
- [ ] Prepare the demo 📅 ${day(-2)}
- [ ] Schedule a retro

## Schedule

| Phase | Owner | Status |
| --- | --- | --- |
| Design | Mina | Done |
| Build | Joon | In progress |
| Launch | Sam | Planned |

## Snippet

\`\`\`js
function greet(name) {
  return "Hello, " + name;
}
\`\`\`

> Keep it simple, ship it small.

[important] [work] Final review 📅 ${day(14)}
`,
    },
    {
      id: ID(3),
      group: "Work",
      ageDays: 2,
      text: `---
id: ${ID(3)}
topics: [roadmap]
color: orange
---
# Meeting notes

[work] Weekly sync

## Attendees

Mina, Joon, Sam

## Decisions

- Move the launch to next sprint
- [ ] Send a summary to the team 📅 ${day(1)}
`,
    },
    {
      id: ID(4),
      group: "Personal",
      ageDays: 4,
      text: `---
id: ${ID(4)}
topics: [books]
color: green
---
# Reading list

[personal]

- *The Pragmatic Programmer*
- *Designing Data-Intensive Applications*
- [x] *Refactoring*
- [ ] *A Philosophy of Software Design*
`,
    },
    {
      id: ID(5),
      group: "Personal",
      ageDays: 6,
      text: `---
id: ${ID(5)}
color: pink
---
# Groceries

[personal]

- [ ] Oat milk
- [ ] Eggs
- [ ] Spinach
- [x] Coffee beans
`,
    },
    {
      id: ID(6),
      group: "Personal",
      ageDays: 9,
      text: `---
id: ${ID(6)}
topics: [travel]
color: teal
start: ${day(20)}
---
# Trip ideas

Spring trip shortlist: Lisbon, Kyoto, Reykjavik.

Book flights 📅 ${day(30)}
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
# Ideas

[idea] A small widget for the dashboard.

~~[idea]~~ Dark launch screen (done)
`,
    },
    {
      id: ID(8),
      group: "",
      ageDays: 20,
      text: `---
id: ${ID(8)}
topics: [food]
---
# Recipe - Pasta

## Ingredients

- 200 g spaghetti
- 2 cloves garlic
- Olive oil, chili flakes

## Steps

1. Boil the pasta.
2. Fry the garlic in oil.
3. Toss together and serve.
`,
    },
  ];
  // The board: Welcome -> Project plan -> Meeting notes are the two arrows (the notes link to each other).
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
      { name: "important", color: "red" },
      { name: "work", color: "blue" },
      { name: "idea", color: "yellow" },
      { name: "personal", color: "green" },
    ],
    welcomeId: ID(1),
    panelsId: ID(3),
    board,
  };
}
