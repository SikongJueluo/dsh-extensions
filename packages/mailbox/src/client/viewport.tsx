import { useEffect, useRef } from 'react'

interface TailProps {
  sessionId: string
  turn: { end: { seq: number } | undefined }
  viewport: ChatViewport
}

function scrollport(marker: HTMLElement) {
  for (let parent = marker.parentElement; parent; parent = parent.parentElement) {
    const { overflowY } = getComputedStyle(parent)
    if (overflowY === 'auto' || overflowY === 'scroll') return parent
  }
  return null
}

/** The slot's own seq can point at the assistant message, not the turn/end event. */
export function ChatTail({ sessionId, turn, viewport }: TailProps) {
  const marker = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const port = marker.current && scrollport(marker.current)
    if (!port || !turn.end) return undefined
    return viewport.observe(sessionId, turn.end.seq, port)
  }, [viewport, sessionId, turn])
  return <span hidden ref={marker} />
}

interface Reader {
  sessionId: string
  ends: Set<number>
  resize: ResizeObserver
}

/** One scroll listener per chat, regardless of how many turn footers are mounted. */
export class ChatViewport {
  private readonly readers = new Map<HTMLElement, Reader>()
  private readonly listeners = new Set<() => void>()

  subscribe(listener: () => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  readThrough(sessionId: string) {
    for (const [port, reader] of this.readers) {
      if (reader.sessionId !== sessionId || !port.isConnected) continue
      if (port.clientHeight === 0 || port.clientWidth === 0) continue
      if (port.scrollHeight - port.clientHeight - port.scrollTop > 1) continue
      if (getComputedStyle(port).visibility === 'visible') return Math.max(...reader.ends)
    }
    return undefined
  }

  private mounting = false

  private readonly notify = () => {
    for (const listener of this.listeners) listener()
  }

  observe(sessionId: string, endSeq: number, port: HTMLElement) {
    let reader = this.readers.get(port)
    if (!reader) {
      const resize = new ResizeObserver(this.notify)
      resize.observe(port)
      port.addEventListener('scroll', this.notify, { passive: true })
      document.addEventListener('visibilitychange', this.notify)
      reader = { sessionId, ends: new Set(), resize }
      this.readers.set(port, reader)
    }
    const { ends, resize } = reader
    ends.add(endSeq)
    if (!this.mounting) {
      this.mounting = true
      queueMicrotask(() => {
        this.mounting = false
        this.notify()
      })
    }
    return () => {
      ends.delete(endSeq)
      if (ends.size > 0) return
      this.readers.delete(port)
      resize.disconnect()
      port.removeEventListener('scroll', this.notify)
      if (this.readers.size === 0) document.removeEventListener('visibilitychange', this.notify)
    }
  }
}
