export interface Card {
  id: string
  sessionId: string
  kind: 'approval' | 'question' | 'result'
  endSeq?: number
  title: string
  preview: string | null
}

const sentences = new Intl.Segmenter('zh', { granularity: 'sentence' })
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' })

export function excerpt(text: string): string {
  const source = text.trim().replaceAll(/\s+/gu, ' ')
  let end = 0
  let count = 0
  for (const { index, segment } of sentences.segment(source)) {
    end = index + segment.length
    if (++count === 2) break
  }
  let length = 0
  for (const { index } of graphemes.segment(source.slice(0, end))) {
    if (length++ === 96) {
      end = index
      break
    }
  }
  if (end === source.length) return source
  return `${source.slice(0, end).trimEnd().replace(/…+$/u, '')}…`
}
