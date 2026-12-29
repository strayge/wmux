import type { PiQuestion, PiQuestionAnswer, PiQuestionContent } from '../shared/pi-questions';
import { MAX_SCREENSHOTS, withImageReferences, type NativeScreenshot } from '../shared/native-agent';

const text = (value: unknown, limit: number, allowBlank = false): value is string =>
  typeof value === 'string' && value.length <= limit && (allowBlank || !!value.trim());
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

function validContent(value: PiQuestionContent): boolean {
  const { image, preview } = value;
  if (image !== undefined && (!text(image, 1_398_130) || !/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(image))) return false;
  return preview === undefined || (object(preview) && (preview.display === 'inline' || preview.display === 'panel')
    && text(preview.html, 524288) && Buffer.byteLength(preview.html) <= 524288);
}

/** A tool name is not proof of the installed extension version or its validation. */
export function readPiQuestion(id: string, value: unknown): PiQuestion | undefined {
  if (!text(id, 1024) || !object(value) || !text(value.label, 40) || !text(value.prompt, 16000)
    || (value.multi !== undefined && typeof value.multi !== 'boolean') || !Array.isArray(value.options)
    || value.options.length > 8 || !validContent(value) || Buffer.byteLength(JSON.stringify(value)) > 3 * 1024 * 1024) return;
  const ids = new Set<string>();
  for (const option of value.options) {
    if (!object(option) || typeof option.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(option.id)
      || ids.has(option.id) || !text(option.label, 160) || !validContent(option)
      || (option.description !== undefined && (typeof option.description !== 'string' || option.description.length > 8000))) return;
    ids.add(option.id);
  }
  return { ...value, id } as unknown as PiQuestion;
}

/** Bind the complete observed batch, rebuilding labels from the host, never from IPC. */
export function questionPrompt(questions: PiQuestion[], answers: PiQuestionAnswer[], context: string) {
  const images: Uint8Array[] = [];
  // Pi takes a single ordered image list. Generate the references here so each
  // image stays with the answer or option note that supplied it.
  const withImages = (value: string | undefined, files?: NativeScreenshot<Uint8Array>[]) => {
    if (files === undefined) return value;
    if (!Array.isArray(files) || !files.length || images.length + files.length > MAX_SCREENSHOTS) throw new Error('Invalid screenshots');
    const result = withImageReferences(value ?? '', files, images.length);
    images.push(...files.map(image => image.file));
    return result.trim();
  };
  if (!questions.length || !Array.isArray(answers) || answers.length !== questions.length) throw new Error('Pending Pi questions changed. Review them before sending.');
  const batch = questions.map((question, index) => {
    const answer = answers[index];
    if (!answer || answer.requestId !== question.id) throw new Error('Stale Pi question');
    const { selected, optionNotes = [] } = answer;
    if (answer.customText !== undefined && !text(answer.customText, 32000, !!answer.images)) throw new Error('Invalid Pi answer');
    const customText = withImages(answer.customText, answer.images);
    if (!Array.isArray(selected) || selected.length > question.options.length || new Set(selected).size !== selected.length
      || (!selected.length && !customText)
      || (!question.multi && selected.length + Number(!!customText) !== 1)
      || !Array.isArray(optionNotes) || optionNotes.length > question.options.length
      || new Set(optionNotes.map(n => n?.id)).size !== optionNotes.length) throw new Error('Invalid Pi answer');
    const choice = (id: string) => {
      const option = question.options.find(o => o.id === id);
      if (!option) throw new Error('Invalid Pi option');
      return { id, label: option.label };
    };
    return {
      requestId: question.id, question: question.prompt, selected: selected.map(choice), customText,
      optionNotes: optionNotes.map(n => {
        if (!text(n?.note, 16000, !!n?.images)) throw new Error('Invalid Pi option note');
        return { ...choice(n.id), note: withImages(n.note, n.images) };
      }),
    };
  });
  const message = `WMUX answers ${context}\n${JSON.stringify({ answers: batch })}`;
  if (message.length > 1_000_000) throw new Error('Pi answer batch is too large');
  return { message, images };
}
