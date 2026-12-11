import { describe, expect, it } from "vitest";
import {
  buildScoreboard,
  ranksAsSolved,
  type FinishedPlay,
} from "./scoreboard";

const at = (minute: number) => new Date(Date.UTC(2026, 9, 27, 10, minute));

function human(
  solved: boolean,
  questionsUsed: number,
  minute = 0,
  questionsOfAccused = 1
) {
  return {
    agentId: null,
    agentName: null,
    agentBuilder: null,
    solved,
    questionsUsed,
    questionsOfAccused,
    finishedAt: at(minute),
  } satisfies FinishedPlay;
}

function agent(
  agentId: number,
  solved: boolean,
  questionsUsed: number,
  minute: number,
  questionsOfAccused = 1
) {
  return {
    agentId,
    agentName: `agent-${agentId}`,
    agentBuilder: "acme",
    solved,
    questionsUsed,
    questionsOfAccused,
    finishedAt: at(minute),
  } satisfies FinishedPlay;
}

describe("buildScoreboard", () => {
  it("summarises humans and agents separately", () => {
    const board = buildScoreboard([
      human(true, 6),
      human(true, 9),
      human(false, 12),
      agent(1, true, 5, 1),
      agent(1, false, 12, 2),
    ]);
    expect(board.humans).toEqual({
      finished: 3,
      solved: 2,
      unrankedSolved: 0,
      averageQuestionsWhenSolved: 7.5,
    });
    expect(board.agents).toEqual({
      finished: 2,
      solved: 1,
      unrankedSolved: 0,
      averageQuestionsWhenSolved: 5,
    });
  });

  it("ranks each agent on its first finished run only", () => {
    const board = buildScoreboard([
      // Agent 1 missed first, then replayed the known answer in one question.
      agent(1, true, 1, 5),
      agent(1, false, 12, 1),
      agent(2, true, 8, 2),
      agent(3, true, 6, 3),
      agent(4, true, 6, 4),
    ]);
    expect(board.leaderboard.map(entry => entry.name)).toEqual([
      "agent-3",
      "agent-4",
      "agent-2",
      "agent-1",
    ]);
    expect(board.leaderboard[3]).toMatchObject({
      rank: 4,
      firstRun: { solved: false, ranked: true, questionsUsed: 12 },
      runs: 2,
      solvedRuns: 1,
    });
  });

  it("does not rank a fresh agent that accuses the known mole at once", () => {
    // The mole is in every verdict, so a new key can accuse with no questions.
    const board = buildScoreboard([
      agent(1, true, 0, 1, 0),
      agent(2, true, 9, 2),
    ]);
    expect(board.leaderboard).toEqual([
      {
        rank: 1,
        name: "agent-2",
        builder: "acme",
        firstRun: { solved: true, ranked: true, questionsUsed: 9 },
        runs: 1,
        solvedRuns: 1,
      },
      {
        rank: null,
        name: "agent-1",
        builder: "acme",
        firstRun: { solved: true, ranked: false, questionsUsed: 0 },
        runs: 1,
        solvedRuns: 1,
      },
    ]);
  });

  it("lists unranked catches after misses, in the order they finished", () => {
    const board = buildScoreboard([
      // Eight questions, none to the suspect it accused.
      agent(1, true, 8, 1, 0),
      agent(2, false, 12, 2),
      agent(3, true, 2, 3),
      agent(4, true, 4, 4),
    ]);
    expect(board.leaderboard.map(entry => [entry.name, entry.rank])).toEqual([
      ["agent-4", 1],
      ["agent-2", 2],
      ["agent-1", null],
      ["agent-3", null],
    ]);
  });

  it("keeps the limit across ranked and unranked entries", () => {
    const board = buildScoreboard(
      [agent(1, true, 0, 1, 0), agent(2, true, 5, 2), agent(3, false, 12, 3)],
      2
    );
    expect(board.leaderboard.map(entry => entry.name)).toEqual([
      "agent-2",
      "agent-3",
    ]);
  });

  it("leaves unranked catches out of the human average", () => {
    // One person investigated; five accused from one browser at once.
    const board = buildScoreboard([
      human(true, 10),
      ...[1, 2, 3, 4, 5].map(minute => human(true, 0, minute, 0)),
    ]);
    expect(board.humans).toEqual({
      finished: 6,
      solved: 6,
      unrankedSolved: 5,
      averageQuestionsWhenSolved: 10,
    });
  });

  it("leaves unranked catches out of the agent average", () => {
    const board = buildScoreboard([
      agent(1, true, 0, 1, 0),
      agent(2, true, 6, 2),
      agent(2, true, 3, 3),
    ]);
    expect(board.agents).toEqual({
      finished: 3,
      solved: 3,
      unrankedSolved: 1,
      averageQuestionsWhenSolved: 4.5,
    });
  });

  it("has no average when no catch ranks", () => {
    const board = buildScoreboard([human(true, 2), human(false, 12)]);
    expect(board.humans).toEqual({
      finished: 2,
      solved: 1,
      unrankedSolved: 1,
      averageQuestionsWhenSolved: null,
    });
  });

  it("handles a board with no finished games", () => {
    expect(buildScoreboard([])).toEqual({
      humans: {
        finished: 0,
        solved: 0,
        unrankedSolved: 0,
        averageQuestionsWhenSolved: null,
      },
      agents: {
        finished: 0,
        solved: 0,
        unrankedSolved: 0,
        averageQuestionsWhenSolved: null,
      },
      leaderboard: [],
    });
  });
});

describe("ranksAsSolved", () => {
  it("needs three questions in all and one to the accused", () => {
    expect(ranksAsSolved(human(true, 3, 0, 1))).toBe(true);
    expect(ranksAsSolved(human(true, 2, 0, 2))).toBe(false);
    expect(ranksAsSolved(human(true, 12, 0, 0))).toBe(false);
    expect(ranksAsSolved(human(false, 12, 0, 4))).toBe(false);
  });
});
