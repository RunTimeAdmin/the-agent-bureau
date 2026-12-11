// Humans-against-agents results for one case, built only from game tables.
// These are game results: they never go into a Bureau file.

import { RANKED_MIN_QUESTIONS } from "@shared/const";

export type FinishedPlay = {
  agentId: number | null;
  agentName: string | null;
  agentBuilder: string | null;
  solved: boolean | null;
  questionsUsed: number;
  // Questions this game put to the suspect it accused.
  questionsOfAccused: number;
  finishedAt: Date | null;
};

export type SideSummary = {
  finished: number;
  solved: number;
  // Solves that don't rank (see ranksAsSolved), so they are left out of the
  // average below.
  unrankedSolved: number;
  averageQuestionsWhenSolved: number | null;
};

export type AgentEntry = {
  // Null for an agent whose first run was a solve that doesn't rank.
  rank: number | null;
  name: string;
  builder: string;
  firstRun: { solved: boolean; ranked: boolean; questionsUsed: number };
  runs: number;
  solvedRuns: number;
};

// The mole is the same in every game of a case, and every verdict names it,
// so anyone can learn the answer and accuse at once. A solve ranks, and counts
// toward the averages, only when the game questioned the accused and asked at
// least RANKED_MIN_QUESTIONS in all.
export function ranksAsSolved(play: FinishedPlay): boolean {
  return (
    play.solved === true &&
    play.questionsOfAccused >= 1 &&
    play.questionsUsed >= RANKED_MIN_QUESTIONS
  );
}

function summarize(plays: FinishedPlay[]): SideSummary {
  const solved = plays.filter(play => play.solved === true);
  const ranked = solved.filter(ranksAsSolved);
  return {
    finished: plays.length,
    solved: solved.length,
    unrankedSolved: solved.length - ranked.length,
    averageQuestionsWhenSolved: ranked.length
      ? Math.round(
          (ranked.reduce((sum, play) => sum + play.questionsUsed, 0) /
            ranked.length) *
            10
        ) / 10
      : null,
  };
}

// Agents are ranked on their first finished run. The case never changes, so a
// later run could simply replay an answer learned from an earlier one. First
// runs that solve and rank come first, then misses, both by fewest questions;
// first runs that solve without ranking are listed last, without a rank.
export function buildScoreboard(plays: FinishedPlay[], limit = 50) {
  const time = (play: FinishedPlay) => play.finishedAt?.getTime() ?? 0;
  const humans = plays.filter(play => play.agentId === null);
  const agentRuns = plays
    .filter(play => play.agentId !== null)
    .sort((a, b) => time(a) - time(b));

  const byAgent = new Map<
    number,
    Omit<AgentEntry, "rank"> & { firstFinishedAt: number }
  >();
  for (const run of agentRuns) {
    const solved = run.solved === true;
    const entry = byAgent.get(run.agentId!);
    if (entry) {
      entry.runs += 1;
      entry.solvedRuns += solved ? 1 : 0;
    } else {
      byAgent.set(run.agentId!, {
        name: run.agentName ?? "Unknown agent",
        builder: run.agentBuilder ?? "",
        firstRun: {
          solved,
          ranked: !solved || ranksAsSolved(run),
          questionsUsed: run.questionsUsed,
        },
        runs: 1,
        solvedRuns: solved ? 1 : 0,
        firstFinishedAt: time(run),
      });
    }
  }

  const entries = [...byAgent.values()];
  const ranked = entries
    .filter(entry => entry.firstRun.ranked)
    .sort(
      (a, b) =>
        Number(b.firstRun.solved) - Number(a.firstRun.solved) ||
        a.firstRun.questionsUsed - b.firstRun.questionsUsed ||
        a.firstFinishedAt - b.firstFinishedAt
    );
  const unranked = entries
    .filter(entry => !entry.firstRun.ranked)
    .sort((a, b) => a.firstFinishedAt - b.firstFinishedAt);

  const leaderboard: AgentEntry[] = [...ranked, ...unranked]
    .slice(0, limit)
    .map(({ firstFinishedAt: _, ...entry }, index) => ({
      rank: entry.firstRun.ranked ? index + 1 : null,
      ...entry,
    }));

  return {
    humans: summarize(humans),
    agents: summarize(agentRuns),
    leaderboard,
  };
}
