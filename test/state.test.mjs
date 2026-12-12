/**
 * lib/state.mjs 的 §11 扩展测试：description / tags 必须能写盘、读回、截断、去重，
 * 且旧 state.json（没有这两个字段）仍然可读。临时目录用 os.tmpdir()，不写 workspace。
 * 另覆盖 Windows 文件语义：rename 覆盖已存在文件、临时性占用错误（EPERM/EBUSY）重试、
 * 坏 JSON 备份。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp, { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createStateStore, normalizeState, renameWithRetry } from '../lib/state.mjs'

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), 'sendcomfy-state-'))
  try {
    const store = createStateStore({ dir })
    await fn({ store, dir })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function record(overrides = {}) {
  return {
    id: 'flow-abc123',
    name: '示例工作流',
    source: 'ui',
    apiGraph: { 1: { class_type: 'SaveImage', inputs: {} } },
    nodes: [{ id: '1', class: 'SaveImage' }],
    params: [],
    promptTargets: { positive: [], negative: [] },
    createdAt: '2026-11-16T00:00:00.000Z',
    updatedAt: '2026-11-16T00:00:00.000Z',
    ...overrides,
  }
}

test('description / tags 写盘后读回仍在（§11.1）', async () => {
  await withStore(async ({ store }) => {
    await store.write({
      baseUrl: 'http://127.0.0.1:8188',
      timeoutSec: 300,
      clientId: 'dsh-sendcomfy-test',
      workflows: [record({ description: '画二次元头像的工作流', tags: ['二次元', '头像'] })],
      lastRuns: [],
    })
    const state = await store.read()
    assert.equal(state.workflows.length, 1)
    assert.equal(state.workflows[0].description, '画二次元头像的工作流')
    assert.deepEqual(state.workflows[0].tags, ['二次元', '头像'])
  })
})

test('description 超 500 字被截断；tags 去空/去重/截断到 12 个', async () => {
  await withStore(async ({ store }) => {
    const longDescription = '长'.repeat(700)
    const tags = ['  a  ', '', 'a', 'b', ...Array.from({ length: 20 }, (_, index) => 'tag-' + index)]
    await store.write({
      baseUrl: 'http://127.0.0.1:8188',
      timeoutSec: 300,
      clientId: 'dsh-sendcomfy-test',
      workflows: [record({ description: longDescription, tags })],
      lastRuns: [],
    })
    const state = await store.read()
    assert.equal(state.workflows[0].description.length, 500)
    assert.ok(state.workflows[0].tags.length <= 12)
    assert.equal(state.workflows[0].tags[0], 'a')
    assert.equal(new Set(state.workflows[0].tags).size, state.workflows[0].tags.length)
  })
})

test('旧 state.json（无 description/tags）可正常读取', async () => {
  await withStore(async ({ store, dir }) => {
    const legacy = {
      baseUrl: 'http://127.0.0.1:8188',
      timeoutSec: 300,
      clientId: 'dsh-sendcomfy-test',
      workflows: [record()],
      lastRuns: [],
    }
    await store.write(legacy)
    const raw = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.equal(raw.workflows[0].description, undefined)
    assert.equal(raw.workflows[0].tags, undefined)
    const state = await store.read()
    assert.equal(state.workflows[0].description, undefined)
    assert.equal(state.workflows[0].tags, undefined)
  })
})

test('normalizeState 保留未知字段的默认行为不变（顶层只保留白名单）', () => {
  const normalized = normalizeState({ baseUrl: 'x', workflows: [record({ description: '  hi  ', tags: [' t ', 't', ''] })] })
  assert.equal(normalized.workflows[0].description, 'hi')
  assert.deepEqual(normalized.workflows[0].tags, ['t'])
})

/* ─────────────── Windows 文件语义：rename 重试 / 覆盖写 / 坏 JSON 备份 ─────────────── */

function errnoError(code, message) {
  const error = new Error(message || `${code}: rename failed`)
  error.code = code
  return error
}

test('writeToDisk：rename 遇 EPERM/EBUSY/EACCES 短暂占用时重试后成功（Windows 常态）', async () => {
  await withStore(async ({ store, dir }) => {
    const originalRename = fsp.rename
    const seenCodes = []
    let calls = 0
    fsp.rename = async (from, to) => {
      calls += 1
      if (calls <= 3) {
        const code = ['EPERM', 'EBUSY', 'EACCES'][calls - 1]
        seenCodes.push(code)
        throw errnoError(code)
      }
      return originalRename(from, to)
    }
    try {
      await store.write({
        baseUrl: 'http://127.0.0.1:8188',
        timeoutSec: 300,
        clientId: 'dsh-sendcomfy-retry',
        workflows: [],
        lastRuns: [],
      })
    } finally {
      fsp.rename = originalRename
    }
    assert.deepEqual(seenCodes, ['EPERM', 'EBUSY', 'EACCES'])
    assert.equal(calls, 4, '前 3 次失败后第 4 次应成功')
    const state = await store.read()
    assert.equal(state.clientId, 'dsh-sendcomfy-retry')
    const leftovers = (await readdir(dir)).filter((name) => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], '成功后不应留下 .tmp 残file')
  })
})

test('writeToDisk：重试耗尽后抛错并清理临时文件', async () => {
  await withStore(async ({ store, dir }) => {
    const originalRename = fsp.rename
    fsp.rename = async () => {
      throw errnoError('EBUSY', 'EBUSY: resource busy or locked, rename')
    }
    let thrown
    try {
      await store.write({
        baseUrl: 'http://127.0.0.1:8188',
        timeoutSec: 300,
        clientId: 'dsh-sendcomfy-busy',
        workflows: [],
        lastRuns: [],
      })
    } catch (error) {
      thrown = error
    } finally {
      fsp.rename = originalRename
    }
    assert.ok(thrown, '重试耗尽后应抛错')
    assert.equal(thrown.code, 'EBUSY')
    const entries = await readdir(dir)
    assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), [], '失败后 .tmp 应被清理')
    assert.ok(!entries.includes('state.json'), 'rename 一直失败时不应留下 state.json')
  })
})

test('renameWithRetry：非临时性错误立即上抛，不空转重试', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sendcomfy-rename-'))
  try {
    const source = join(dir, 'source.txt')
    await writeFile(source, 'x', 'utf8')
    const target = join(dir, 'nested', 'target.txt') // nested 目录不存在 → ENOENT，非临时性
    let calls = 0
    const originalRename = fsp.rename
    fsp.rename = async (from, to) => {
      calls += 1
      return originalRename(from, to)
    }
    try {
      await assert.rejects(() => renameWithRetry(source, target), (error) => error.code === 'ENOENT')
    } finally {
      fsp.rename = originalRename
    }
    assert.equal(calls, 1, 'ENOENT 不在重试集合里，只应调用一次')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('state.json 连续覆盖写 + 坏 JSON 备份为 state.bad-*.json', async () => {
  await withStore(async ({ store, dir }) => {
    await store.write({
      baseUrl: 'http://127.0.0.1:8188',
      timeoutSec: 300,
      clientId: 'first',
      workflows: [],
      lastRuns: [],
    })
    // 第二次写覆盖已存在的 state.json（Windows MoveFileEx REPLACE_EXISTING 语义）
    await store.write({
      baseUrl: 'http://127.0.0.1:9999',
      timeoutSec: 60,
      clientId: 'second',
      workflows: [],
      lastRuns: [],
    })
    const state = await store.read()
    assert.equal(state.clientId, 'second')
    assert.equal(state.baseUrl, 'http://127.0.0.1:9999')

    // 坏 JSON：读回应回默认，且原文件被备份成 state.bad-<ts>-<hex>.json
    await writeFile(join(dir, 'state.json'), '{ not json', 'utf8')
    const fallback = await store.read()
    assert.ok(fallback.clientId.startsWith('dsh-sendcomfy-'), '坏 JSON 应回默认 State')
    const entries = await readdir(dir)
    const backups = entries.filter((name) => name.startsWith('state.bad-') && name.endsWith('.json'))
    assert.equal(backups.length, 1, `坏 JSON 应备份一次，实际：${JSON.stringify(entries)}`)
    assert.equal(await readFile(join(dir, backups[0]), 'utf8'), '{ not json')
  })
})
