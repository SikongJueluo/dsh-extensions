/**
 * Save-lifecycle state and the transition an edit applies to it; a blocked write stays blocked
 * until the page reloads the file.
 * @module dsh-crew/client/save-state
 */

/** One policy write attempt the save bar reports. */
export type SaveState =
  | { status: 'idle' }
  | { status: 'saving' }
  | { status: 'saved' }
  | { status: 'conflict' }
  | { status: 'error'; code: number; message: string }
  | { status: 'blocked'; code: number; message: string }

/**
 * Apply an edit to the save lifecycle: an in-flight or blocked write keeps its state, anything
 * else returns to idle.
 * @param state - Current save state.
 * @returns The state the edited draft should show.
 */
export function resetSaveStateOnEdit(state: SaveState): SaveState {
  return state.status === 'saving' || state.status === 'blocked' ? state : { status: 'idle' }
}
