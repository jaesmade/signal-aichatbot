import assert from 'node:assert/strict';
import test from 'node:test';
import { remainingPromptBytes, selectContextTurns } from '../public/chat-context.mjs';

test('the prompt limit counts UTF-8 bytes after trimming', () => {
  assert.equal(remainingPromptBytes('x'.repeat(2520)), 280);
  assert.equal(remainingPromptBytes(' \n' + '🙂'.repeat(700) + ' \t'), 0);
  assert.equal(remainingPromptBytes('🙂'.repeat(700) + 'é'), -2);
});

test('context includes a turn that fits exactly and stops at the first turn that does not fit', () => {
  const newest = { prompt: '🙂'.repeat(100), reply: 'é'.repeat(34) };
  const middle = { prompt: 'hi', reply: 'x'.repeat(440) };
  const oldest = { prompt: 'hi', reply: 'hi' };
  const history = [newest, middle, oldest];

  assert.deepEqual(selectContextTurns(history, 'x'.repeat(2800)), [newest]);
  assert.deepEqual(selectContextTurns(history, 'x'.repeat(2750)), [newest]);
  assert.deepEqual(selectContextTurns(history, 'x'.repeat(2290)), history);
});

test('context keeps at most the eight most recent turns even when more fit in the budget', () => {
  const history = Array.from({ length: 10 }, (_, index) => ({ prompt: String(index), reply: 'ok' }));
  assert.deepEqual(selectContextTurns(history, 'hello'), history.slice(0, 8));
});
