// C0 controls except tab and newline, DEL, C1 controls and invisible marks.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\p{Default_Ignorable_Code_Point}]/gu;

/** Keep line breaks and tabs for callers that lay out a block. */
export function cleanTerminalText(text: string): string {
  return text.replace(HIDDEN, '');
}

/** Escape hidden characters in JSON without changing the values it encodes. */
export function escapeTerminalJson(json: string): string {
  return json.replace(HIDDEN, point => point.split('').map(unit =>
    `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));
}
