/** Strip OSC hyperlinks and terminal controls without interpreting tool output as markup. */
export function plain(text: string): string {
  // eslint-disable-next-line no-control-regex -- Tool output can contain terminal control sequences.
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // eslint-disable-next-line no-control-regex -- Keep only printable output, tabs and line breaks.
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

export function plainStatus(text: string): string {
  return plain(text).replace(/[\t\r\n]/g, '');
}
