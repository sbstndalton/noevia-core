'use strict';
// Track R16: a Diary extras preparation's recovery journal (diary-jobs.cjs `start(..., kind: 'preparation')`) on a
// turn the front's native executor runs. chat.cjs handleChatTurn starts the journal; for a turn it keeps, `send` feeds
// it every event and handleChatTurn's finally finishes it. For a handed-off turn (a front naming `diary-journal`) the
// events after the cut are the front's: core holds the journal here under a handle the prepared frame names, and the
// front's `diary-journal` op (rust-chat-native.cjs) feeds it the same events in the same order and finishes it.
// A journal the front stops feeding is finished after IDLE_MS, as a running record is when this process stops
// (diary-jobs.cjs finish: a record still running reads `uncertain`). That clock starts when the turn is handed over
// (`handedOver`); before that the turn is chat.cjs's, whose handleChatTurn lets go of a journal it did not hand over.

const crypto = require('node:crypto');

const IDLE_MS = 15 * 60 * 1000;
// Journals held at once; a turn that finds no room stays here ('diary-recovery').
const MAX = 64;
const HANDLE = /^[0-9a-f]{32}$/;

function createJournals({ idleMs = IDLE_MS, max = MAX, setTimer = setTimeout, clearTimer = clearTimeout, log = (line) => console.warn(line) } = {}) {
  const held = new Map();
  const arm = (handle, entry) => {
    if (entry.timer) clearTimer(entry.timer);
    entry.timer = setTimer(() => {
      if (held.get(handle) !== entry) return;
      held.delete(handle);
      try { entry.journal.finish(); } catch (error) { log(`[chat] a held Diary journal could not be finished: ${String(error?.message || error).slice(0, 200)}`); }
    }, idleMs);
    entry.timer?.unref?.();
  };
  return {
    /** Whether one more journal can be held now. */
    room: () => held.size < max,
    /**
     * Holds `journal` ({event, finish}) for `user`'s front; its handle (32 hex, from `mint`), or null when there is no
     * room. chat.cjs mints it from its own crypto (a random UUID's hex), so a recording's handle is its counter's.
     */
    hold(journal, user, mint = () => crypto.randomBytes(16).toString('hex')) {
      if (!journal || typeof journal.event !== 'function' || typeof journal.finish !== 'function' || typeof user !== 'string' || !user) return null;
      if (held.size >= max) return null;
      const handle = mint();
      if (typeof handle !== 'string' || !HANDLE.test(handle) || held.has(handle)) return null;
      const entry = { journal, user, timer: null };
      held.set(handle, entry);
      return handle;
    },
    /** The turn went to the front with the handle: the idle clock starts. False when nothing is held under it. */
    handedOver(handle) {
      const entry = held.get(handle);
      if (!entry) return false;
      arm(handle, entry);
      return true;
    },
    /** Lets go of a held journal without finishing it (the turn stayed here after all: its finish is chat.cjs's). */
    release(handle) {
      const entry = held.get(handle);
      if (!entry) return;
      held.delete(handle);
      if (entry.timer) clearTimer(entry.timer);
    },
    /**
     * The front's op: `events` in order into the journal, then its finish when `finish`. False when no journal is held
     * under `handle` for `user` (never held, finished, or idle too long).
     */
    feed(handle, user, events, finish) {
      if (typeof handle !== 'string' || !HANDLE.test(handle)) return false;
      const entry = held.get(handle);
      if (!entry || entry.user !== user) return false;
      try {
        for (const event of events) entry.journal.event(event);
      } finally {
        if (finish) {
          held.delete(handle);
          if (entry.timer) clearTimer(entry.timer);
          entry.journal.finish();
        } else arm(handle, entry);
      }
      return true;
    },
    size: () => held.size,
  };
}

module.exports = { IDLE_MS, MAX, createJournals, journals: createJournals() };
