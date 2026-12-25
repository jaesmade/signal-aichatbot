export const MAX_PROMPT_BYTES = 2800;
export const MAX_CONTEXT_TURNS = 8;

const CONTEXT_BYTES = 3300;
const TURN_OVERHEAD_BYTES = 32;
const encoder = new TextEncoder();
const byteLength = text => encoder.encode(text).length;

export function remainingPromptBytes(prompt) {
  return MAX_PROMPT_BYTES - byteLength(prompt.trim());
}

// Successful turns are ordered newest first. Keep a contiguous run of recent turns.
export function selectContextTurns(history, prompt) {
  let remaining = CONTEXT_BYTES - byteLength(prompt.trim());
  const selected = [];
  for (const turn of history.slice(0, MAX_CONTEXT_TURNS)) {
    remaining -= byteLength(turn.prompt + turn.reply) + TURN_OVERHEAD_BYTES;
    if (remaining < 0) break;
    selected.push(turn);
  }
  return selected;
}
