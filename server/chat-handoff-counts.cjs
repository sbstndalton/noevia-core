'use strict';
// Track R16 (R8 decision D19): how often each refusal reason keeps a chat turn in this process instead of the front's
// native executor, counted at the cut (chat.cjs) and logged as names and counts only, so a release's logs show which
// reasons still occur in production. Nothing here changes a turn; a fault here is swallowed.

// A summary line after the first counted turn, then every EVERY turns, or at the next turn an hour after the last line.
const EVERY = 25;
const INTERVAL_MS = 60 * 60 * 1000;
// Reasons are rust-chat-native.cjs REFUSALS names and chat.cjs's own ('refusal-input', 'reserved-text', 'frame-size'),
// plus the outcomes 'native' (handed off), 'not-requested' (the front did not ask) and 'aborted' (the client left
// before the frame went out). Anything else is counted as 'other'.
const NAME = /^[a-z][a-z-]{0,39}$/;
const OUTCOMES = new Set(['native', 'not-requested', 'aborted']);

function createCounts({ log = (line) => console.log(line), now = () => Date.now() } = {}) {
  const first = new Map(), any = new Map();
  let turns = 0, loggedAt = null;
  const bump = (map, name) => { const key = typeof name === 'string' && NAME.test(name) ? name : 'other'; map.set(key, (map.get(key) || 0) + 1); };
  const list = (map) => [...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, n]) => `${k}=${n}`).join(' ');
  /**
   * One turn at the cut: `outcome` is 'native', 'not-requested' or the reason that kept it here; `also` the other
   * reasons refusal() would name for it (rust-chat-native.cjs refusals(), without the first).
   */
  function note(outcome, also = []) {
    try {
      turns += 1;
      bump(first, outcome);
      const seen = new Set();
      for (const why of [outcome, ...(Array.isArray(also) ? also : [])]) {
        if (OUTCOMES.has(why) || seen.has(why)) continue;
        seen.add(why); bump(any, why);
      }
      const at = now();
      if (loggedAt === null || turns % EVERY === 0 || at - loggedAt >= INTERVAL_MS) {
        loggedAt = at;
        log(`[chat] native hand-off counts after ${turns} turns: first ${list(first)}; any ${list(any) || 'none'}`);
      }
    } catch { /* the log only */ }
  }
  return { note, snapshot: () => ({ turns, first: Object.fromEntries(first), any: Object.fromEntries(any) }) };
}

module.exports = { EVERY, INTERVAL_MS, createCounts, counts: createCounts() };
