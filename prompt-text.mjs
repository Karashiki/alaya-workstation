// Historical text and filenames must never turn into fresh skill invocations.
export const skill = /\$[a-zA-Z_][\w-]*/g;
export function passiveText(text) {
  return text.replace(skill, token=>'＄'+token.slice(1));
}
