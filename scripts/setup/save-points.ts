/**
 * The moments in a campaign build where the user's work should be saved to GitHub.
 *
 * Deliberately few. A user who is told to commit after every action stops reading the
 * instruction, and the one time it actually mattered goes past unnoticed. Each checkpoint
 * below earns its place by answering one of two questions: what would have to be redone by
 * hand if this machine died right now, or what does the background runner need in the
 * repository before it can work at all.
 *
 * Nothing here ever names a secret. The repository already ignores `.env`, every `.env.*`,
 * the local setup state under `.techify/`, key files, and every raw lead export, so a
 * checkpoint cannot carry a credential or a lead's details even if someone asked it to. The
 * accompanying test asserts exactly that rather than trusting this comment.
 *
 * The user saves through the source-control controls in their chosen IDE. The assistant may
 * prepare a commit and push only after it shows the exact file summary and commit message and
 * receives approval for that save action.
 */

export type SaveCheckpoint = {
  id: string;
  /** When to say it, in terms of the user's journey. */
  after: string;
  /** What is being saved, in the user's words. */
  describes: string;
  /** Why it matters, so the assistant can answer "can I skip this?" honestly. */
  reason: string;
  /** The suggested commit message. Short, plain, and about their work. */
  message: string;
  /**
   * Repository-relative paths this checkpoint covers. `<slug>` stands for the campaign
   * folder. Every one is a tracked file: no secret, no local state, no lead export.
   */
  paths: readonly string[];
};

export const SAVE_CHECKPOINTS: readonly SaveCheckpoint[] = [
  {
    id: "setup_approved",
    after: "the user confirms their campaign summary and the generated brief is ready",
    describes: "your campaign plan and the answers you gave",
    reason:
      "This is everything the user shared during the campaign conversation. Losing it means answering the whole"
      + " questionnaire again from scratch.",
    message: "Save my campaign setup",
    paths: [
      "techify.config.json",
      "scripts/campaigns/<slug>/intake.json",
      "scripts/campaigns/<slug>/campaign-brief.md",
      "scripts/campaigns/<slug>/.metadata.json",
    ],
  },
  {
    id: "copy_approved",
    after: "the user approves their email copy",
    describes: "your approved emails and the record of your approval",
    reason:
      "The approval is bound to the exact wording. Losing either means regenerating the copy"
      + " and asking the user to read and approve it again.",
    message: "Save my approved email copy",
    paths: [
      "scripts/campaigns/<slug>/strategy.md",
      "scripts/campaigns/<slug>/copy/",
      "scripts/campaigns/<slug>/ab-testing/",
      "scripts/campaigns/<slug>/.metadata.json",
    ],
  },
  {
    id: "before_background_sourcing",
    after: "the user approves their lead search, and before background sourcing is switched on",
    describes: "your campaign settings and your approved search limits",
    reason:
      "This one is not optional. The background runner works from a copy of the repository, so"
      + " anything not pushed does not exist as far as it is concerned. Without these it cannot"
      + " find the campaign or confirm the search was approved, and it refuses to run.",
    message: "Save my campaign settings for background sourcing",
    paths: [
      "scripts/campaigns/<slug>/campaign.config.json",
      "scripts/campaigns/<slug>/leads/",
      "scripts/campaigns/<slug>/.metadata.json",
    ],
  },
];

/** The lines the assistant reads to the user at a checkpoint. */
export function saveCheckpointInstructions(checkpoint: SaveCheckpoint): string[] {
  return [
    "This is a good point to save your work to GitHub.",
    "",
    `I can commit and push ${checkpoint.describes} for you.`,
    `Proposed commit message: ${checkpoint.message}`,
    "",
    "I will inspect the pending files first and exclude credentials, local setup state, provider exports, and raw leads.",
    "Would you like me to show the safe file summary and then save it? Nothing is committed or pushed until you approve.",
  ];
}

export function saveCheckpoint(id: string): SaveCheckpoint | undefined {
  return SAVE_CHECKPOINTS.find((checkpoint) => checkpoint.id === id);
}
