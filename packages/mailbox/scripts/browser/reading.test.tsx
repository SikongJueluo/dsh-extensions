import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { ChatTail, ChatViewport } from '../../src/client/viewport'

export async function checkReading() {
  const port = document.createElement('div')
  port.style.cssText = 'height:120px; overflow-y:auto; position:fixed; top:0; width:160px'
  document.body.append(port)
  const root = createRoot(port)
  const viewport = new ChatViewport()
  const readings: (number | undefined)[] = []
  const unsubscribe = viewport.subscribe(() => {
    readings.push(viewport.readThrough('A'))
  })
  function show(height: number, ends: number[]) {
    flushSync(() =>
      root.render(
        <div style={{ height, overflow: 'clip' }}>
          {ends.map((seq) => (
            <ChatTail key={seq} sessionId="A" turn={{ end: { seq } }} viewport={viewport} />
          ))}
        </div>,
      ),
    )
  }
  function expectReading(seq: number | undefined, message: string) {
    if (viewport.readThrough('A') !== seq || viewport.readThrough('B') !== undefined) {
      throw new Error(`Chat reading: ${message}`)
    }
  }
  try {
    show(500, [12, 24])
    await Promise.resolve()
    expectReading(undefined, 'opening at the top')
    port.scrollTop = port.scrollHeight - port.clientHeight - 12
    expectReading(undefined, 'still above bottom')
    port.scrollTop = port.scrollHeight
    port.dispatchEvent(new Event('scroll'))
    if (readings.at(-1) !== 24) throw new Error('Scroll did not report the newest mounted turn')
    expectReading(24, 'reached bottom')
    show(800, [12, 24, 36])
    await Promise.resolve()
    expectReading(undefined, 'new reply grew beyond the old bottom')
    port.scrollTop = port.scrollHeight
    expectReading(36, 'reached new reply')
    port.hidden = true
    expectReading(undefined, 'hidden transcript')
    port.hidden = false
    show(60, [42])
    await Promise.resolve()
    expectReading(42, 'short transcript')
    show(60, [])
    expectReading(undefined, 'unmounted tail')
    const before = readings.length
    port.dispatchEvent(new Event('scroll'))
    if (readings.length !== before) throw new Error('Leaked transcript listener')
  } finally {
    unsubscribe()
    root.unmount()
    port.remove()
  }
}
