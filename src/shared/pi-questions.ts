/** File references are resolved by the Native Pi tool, never by desktop IPC. */
export interface PiQuestionContent {
  image?: string;
  preview?: { display: 'inline' | 'panel'; html: string };
}

export interface PiQuestion extends PiQuestionContent {
  id: string;
  label: string;
  prompt: string;
  multi?: boolean;
  options: Array<PiQuestionContent & { id: string; label: string; description?: string }>;
}

/** Notes describe alternatives, not necessarily the user's selection. */
export interface PiQuestionAnswer {
  requestId: string;
  selected: string[];
  customText?: string;
  optionNotes?: { id: string; note: string }[];
}
