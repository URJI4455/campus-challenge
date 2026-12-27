export type CampaignState = "upcoming" | "active" | "ended";
export type CampaignTransition = "none" | "open" | "end";
export const logicQuestionTwo =
  "A bag contains 3 red balls, 3 blue balls, and 3 green balls. Without looking, what is the minimum number of balls you must take to guarantee that at least two balls have the same color?";

export function publicQuestionText(position: number, configuredText: string | null): string | null {
  if (position >= 1 && position <= 3) {
    return `What is one upcoming Campus service or product you think may be introduced? (Guess ${position} of 3.)`;
  }
  if (position === 5) return logicQuestionTwo;
  return configuredText;
}

export function allQuestionsApproved(questions: ReadonlyArray<{
  question_text: string | null;
  private_criteria: unknown;
  approved: boolean;
}>): boolean {
  return questions.length === 5 && questions.every((question) =>
    Boolean(question.question_text?.trim()) &&
    question.approved &&
    Array.isArray(question.private_criteria) &&
    question.private_criteria.length > 0
  );
}

export function campaignTransition(input: {
  state: CampaignState;
  scheduledAt: Date | null;
  endsAt: Date | null;
  now: Date;
  questionsReady: boolean;
}): CampaignTransition {
  if (input.state === "active" && input.endsAt && input.endsAt.getTime() <= input.now.getTime()) return "end";
  if (input.state === "upcoming" && input.scheduledAt &&
      input.scheduledAt.getTime() <= input.now.getTime() && input.questionsReady) return "open";
  return "none";
}

export function campaignEnd(startedAt: Date): Date {
  return new Date(startedAt.getTime() + 72 * 60 * 60 * 1000);
}

export function resolveAdditionalQuestionScores(scores: ReadonlyArray<{
  participantId: number;
  score: 0 | 1;
}>): {
  outcome: "winner_selected" | "no_unique_winner";
  winners: number[];
  nextTieParticipants: number[];
} {
  const leaders = scores.filter((item) => item.score === 1);
  const winners = leaders.length === 1 ? leaders.map((item) => item.participantId) : [];
  return {
    outcome: winners.length === 1 ? "winner_selected" : "no_unique_winner",
    winners,
    nextTieParticipants: leaders.length > 1
      ? leaders.map((item) => item.participantId)
      : leaders.length === 0
        ? scores.map((item) => item.participantId)
        : []
  };
}
