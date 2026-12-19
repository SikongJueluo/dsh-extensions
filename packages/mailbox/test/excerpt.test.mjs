import assert from 'node:assert/strict'
import test from 'node:test'
import { excerpt } from '../src/shared.ts'

test('摘要保留短句和版本号，只有省略内容时才补省略号', () => {
  assert.equal(excerpt('  已完成。\n'), '已完成。')
  assert.equal(excerpt('已更新到 1.2.3。\n\n测试通过！'), '已更新到 1.2.3。 测试通过！')
  assert.equal(excerpt('确认写入？需要你的同意。其他信息。'), '确认写入？需要你的同意。…')
  assert.equal(excerpt('Build passed. Tests passed. More details.'), 'Build passed. Tests passed.…')
})

test('裁短超长单句时不拆开表情', () => {
  const long = '字'.repeat(95)
  assert.equal(excerpt(`${long}👩🏽‍💻`), `${long}👩🏽‍💻`)
  assert.equal(excerpt(`${long}👩🏽‍💻尾`), `${long}👩🏽‍💻…`)
})
