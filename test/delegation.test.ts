import { expect, it } from 'vitest';
import { withoutDelegationNote } from '../src/shared/delegation.js';

it.each([
  ['Fix it\n\n[[COS_DELEGATE]] Codex does this work', 'Fix it'],
  // ChatGPT stores inserted text with its Markdown escaped.
  ['Fix it\n\n\\[\\[COS\\_DELEGATE\\]\\] Codex does this work', 'Fix it'],
  ['How do I DELEGATE this [[task]]?', 'How do I DELEGATE this [[task]]?']
])('records %j without the delegation note', (sent, recorded) => {
  expect(withoutDelegationNote(sent)).toBe(recorded);
});
