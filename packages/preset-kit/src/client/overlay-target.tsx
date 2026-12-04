import type { SnapshotStore } from './model-directory.js'

type OverlayTarget = HTMLDivElement | null

export function createOverlayTarget() {
  let target: OverlayTarget = null
  const listeners = new Set<() => void>()
  const store: SnapshotStore<OverlayTarget> = {
    getSnapshot: () => target,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
  function OverlayTargetSlot() {
    return <div className="dsh-preset-model-overlay" ref={setTarget} />
  }
  function setTarget(next: OverlayTarget) {
    target = next
    for (const listener of listeners) listener()
  }
  return { store, OverlayTargetSlot }
}
