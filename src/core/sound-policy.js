export const TERMINAL_SOUND_PRIORITY = Object.freeze({
  alert: 3,
  waiting: 2,
  done: 1
});

/**
 * Determine which terminal status sound (if any) should play on a snapshot transition.
 * Picks the highest-priority newly entered terminal state across active sessions.
 */
export function pickStatusSoundEvent(prevStatusMap, sessions, hasBaseline) {
  const nextMap = new Map();
  for (const s of sessions || []) {
    if (s && s.id) nextMap.set(s.id, s.status);
  }

  if (!hasBaseline) {
    return { event: null, nextMap };
  }

  let bestEvent = null;
  let bestPriority = 0;

  for (const s of sessions || []) {
    if (!s || !s.id) continue;
    const prevStatus = prevStatusMap?.get(s.id);
    if (prevStatus === s.status) continue;
    const priority = TERMINAL_SOUND_PRIORITY[s.status] || 0;
    if (priority > bestPriority) {
      bestPriority = priority;
      bestEvent = s.status;
    }
  }

  return { event: bestEvent, nextMap };
}
