/**
 * The note a delegated message ends with (extension/content.js `withDelegation`), Markdown-escaped or
 * not. It is an instruction to ChatGPT, never the person's words, so the app records without it.
 */
const DELEGATION_NOTE = /\s*(?:\\?\[){2}COS\\?_DELEGATE(?:\\?\]){2}[\s\S]*$/;

export function withoutDelegationNote(text: string): string {
  return text.includes('DELEGATE') ? text.replace(DELEGATION_NOTE, '') : text;
}
