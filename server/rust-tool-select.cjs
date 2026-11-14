'use strict';
// council p18-4: with NOEVIA_RUST_TOOL_SELECT=1 the Rust front picks a message's toolboxes and skills
// (noevia-rs tool_select.rs over crates/tool-router: the same rules as chat-tool-routing.cjs and
// chat-skill-routing.cjs, over the front's catalogue and the active embedding target) and this process
// asks it first. Anything but a well-formed 200 (an older front's 404, a 503 while its catalogue is not
// ready, a timeout, a malformed answer) falls back to this process's own router, so a mixed pair picks
// as before. Unset, the routers are returned unchanged.
const TOOL_SELECT_WAIT_MS = 12000; // two embed calls with the routers' 5 s deadlines, plus the round trip

const frontOwnsSelect = (env = process.env) => env.NOEVIA_RUST_TOOL_SELECT === '1';
const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');

function validSelection(body, selected) {
  if (!body || typeof body !== 'object' || !strings(body.ids) || typeof body.routed !== 'boolean') return false;
  // The front only ever narrows: an id outside the selection is a malformed answer.
  const inSelection = new Set(selected);
  return body.ids.every((id) => inSelection.has(id));
}

function withFrontToolSelect(local, { client, env = process.env, logger = console } = {}) {
  if (!frontOwnsSelect(env) || !client || typeof client.toolSelect !== 'function') return local;
  let warned = false;
  const fallBack = (why) => { if (!warned) { warned = true; logger.warn(`[tool-select] front did not pick (${why}); this process picks`); } };
  return {
    async select(selectedIds, message) {
      // Only the shapes the front reads; anything else is this process's own answer, as before.
      if (!strings(selectedIds)) return local.select(selectedIds, message);
      try {
        const { status, body } = await client.toolSelect({ selected: selectedIds, message: String(message || '') });
        if (status === 200 && validSelection(body, selectedIds)) return body;
        fallBack(`status ${status}`);
      } catch (err) {
        fallBack((err && err.code) || 'unreachable');
      }
      return local.select(selectedIds, message);
    },
  };
}

function withFrontSkillSelect(local, { client, env = process.env, logger = console } = {}) {
  if (!frontOwnsSelect(env) || !client || typeof client.skillSelect !== 'function') return local;
  let warned = false;
  const fallBack = (why) => { if (!warned) { warned = true; logger.warn(`[skill-select] front did not pick (${why}); this process picks`); } };
  return {
    async select(skills, message) {
      if (!Array.isArray(skills)) return local.select(skills, message);
      try {
        const { status, body } = await client.skillSelect({ skills, message: String(message || '') });
        if (status === 200 && body && Array.isArray(body.loaded) && typeof body.reason === 'string') {
          // The caller gets its own skill objects back, as the local router returns them.
          const own = body.loaded.map((l) => skills.find((s) => s && l && s.file === l.file && s.name === l.name && s.content === l.content));
          if (own.every(Boolean)) return { ...body, loaded: own };
        }
        fallBack(`status ${status}`);
      } catch (err) {
        fallBack((err && err.code) || 'unreachable');
      }
      return local.select(skills, message);
    },
  };
}

module.exports = { TOOL_SELECT_WAIT_MS, frontOwnsSelect, withFrontToolSelect, withFrontSkillSelect };
