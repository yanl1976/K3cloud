import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  buildIdentityIndex,
  buildIdentityIndexFromData,
  collectIdentityCandidates,
  resolveIdentity,
  createIdentityResolver,
  createFileIdentityStore,
  loadIdentityMapFile
} from '../src/identity.js'

const index = buildIdentityIndex({
  primaryRows: [
    { FUSERID: 100077, FOPENID: '64eea3d9e4b0dd4c71559e7c' },
    { FUSERID: 100644, FOPENID: '64eecd3fe4b07bd2ddbf4a3e' }
  ],
  fallbackRows: [
    { FUSERID: 100800, FEID: 25450299, FOPENID: '', FUSERNAMECN: '罗小琴' }
  ]
})

const multiItem = {
  assignId: 'assign-1',
  approvalMode: 'or',
  receiverIds: ['100077', '100644'],
  eligibleReceiverIds: ['100077', '100644'],
  receiverStates: [
    { receiverId: '100077', name: '严浪', state: 'active', actionResult: '' },
    { receiverId: '100644', name: '马家梅', state: 'active', actionResult: '' }
  ]
}

test('云之家身份映射索引兼容 FOPENID 与 FEID，过滤无效值', () => {
  assert.equal(index.get('64eea3d9e4b0dd4c71559e7c').userId, '100077')
  assert.equal(index.get('64eecd3fe4b07bd2ddbf4a3e').userId, '100644')
  assert.equal(index.get('25450299').userId, '100800')
  assert.equal(index.has('push_all_users'), false)
  const fromData = buildIdentityIndexFromData({
    '64eea3d9e4b0dd4c71559e7c': { userId: '100077', name: '严浪' },
    'push_all_users': { userId: '0' }
  })
  assert.equal(fromData.get('64eea3d9e4b0dd4c71559e7c').name, '严浪')
  assert.equal(fromData.has('push_all_users'), false)
})

test('collectIdentityCandidates 递归提取标识、openid 与姓名候选', () => {
  const { ids, names, openIds } = collectIdentityCandidates({
    code: 200,
    errMsg: '',
    data: { openid: '64eea3d9e4b0dd4c71559e7c', name: '严浪', dept: [{ id: 'D1' }] }
  })
  assert.ok(ids.includes('64eea3d9e4b0dd4c71559e7c'))
  assert.ok(names.includes('严浪'))
  assert.deepEqual(openIds, ['64eea3d9e4b0dd4c71559e7c'])
})

test('resolveIdentity 按云之家 openid 自动匹配待办接收人', () => {
  const result = resolveIdentity({
    item: multiItem,
    index,
    person: { code: 200, data: { openid: '64eecd3fe4b07bd2ddbf4a3e', name: '马家梅' } }
  })
  assert.equal(result.matched, true)
  assert.equal(result.receiverId, '100644')
  assert.equal(result.name, '马家梅')
  assert.equal(result.eligible, true)
  assert.equal(result.source, 'cloudId')
  assert.equal(result.cloudOpenId, '64eecd3fe4b07bd2ddbf4a3e')
})

test('resolveIdentity 匹配到的不是该待办接收人时不自动绑定', () => {
  const result = resolveIdentity({
    item: multiItem,
    index,
    person: { code: 200, data: { openid: '64eea3d9e4b0dd4c71559e7c' } }
  })
  assert.equal(result.matched, true)
  assert.equal(result.receiverId, '100077')
  const outsider = resolveIdentity({
    item: multiItem,
    index: buildIdentityIndex({ primaryRows: [{ FUSERID: 999999, FOPENID: 'aaaaaaaaaaaaaaaaaaaaaaaa' }] }),
    person: { code: 200, data: { openid: 'aaaaaaaaaaaaaaaaaaaaaaaa' } }
  })
  assert.equal(outsider.matched, false)
  assert.equal(outsider.reason, 'NOT_RECEIVER')
})

test('resolveIdentity 映射不到时仅按姓名给出建议，不自动绑定，同名不猜', () => {
  const byName = resolveIdentity({
    item: multiItem,
    index: new Map(),
    person: { code: 200, data: { name: '严浪' } }
  })
  assert.equal(byName.matched, false)
  assert.equal(byName.reason, 'NAME_ONLY')
  assert.equal(byName.receiverId, undefined)
  assert.deepEqual(byName.suggested, { receiverId: '100077', name: '严浪', eligible: true })
  const dup = resolveIdentity({
    item: {
      ...multiItem,
      receiverStates: [
        { receiverId: '1', name: '张三', state: 'active' },
        { receiverId: '2', name: '张三', state: 'active' }
      ],
      receiverIds: ['1', '2'],
      eligibleReceiverIds: ['1', '2']
    },
    index: new Map(),
    person: { code: 200, data: { name: '张三' } }
  })
  assert.equal(dup.matched, false)
  assert.equal(dup.suggested, undefined)
})

test('resolveIdentity 命中但不在可操作状态时标记 eligible=false', () => {
  const serialItem = {
    ...multiItem,
    approvalMode: 'countersign_serial',
    eligibleReceiverIds: ['100077'],
    receiverStates: [
      { receiverId: '100077', name: '严浪', state: 'active', actionResult: '' },
      { receiverId: '100644', name: '马家梅', state: 'waiting', actionResult: '' }
    ]
  }
  const waiting = resolveIdentity({
    item: serialItem,
    index,
    person: { code: 200, data: { openid: '64eecd3fe4b07bd2ddbf4a3e' } }
  })
  assert.equal(waiting.matched, true)
  assert.equal(waiting.eligible, false)
  assert.equal(waiting.state, 'waiting')
})

test('resolveIdentity 对演示单同样可按真实云之家身份自动匹配，假身份回落手动选择', () => {
  const demoItem = {
    ...multiItem,
    demo: true,
    receiverIds: ['100077', '100644'],
    eligibleReceiverIds: ['100077', '100644'],
    receiverStates: [
      { receiverId: '100077', name: '严浪', state: 'active', actionResult: '' },
      { receiverId: '100644', name: '马家梅', state: 'active', actionResult: '' }
    ]
  }
  const real = resolveIdentity({
    item: demoItem,
    index,
    person: { code: 200, data: { openid: '64eea3d9e4b0dd4c71559e7c' } }
  })
  assert.equal(real.matched, true)
  assert.equal(real.receiverId, '100077')
  assert.equal(real.eligible, true)
  const fake = resolveIdentity({
    item: {
      ...multiItem,
      demo: true,
      receiverIds: ['demo_u1', 'demo_u2'],
      eligibleReceiverIds: ['demo_u1', 'demo_u2'],
      receiverStates: [
        { receiverId: 'demo_u1', name: '演示审批人甲', state: 'active', actionResult: '' },
        { receiverId: 'demo_u2', name: '演示审批人乙', state: 'active', actionResult: '' }
      ]
    },
    index,
    person: { code: 200, data: { openid: '64eea3d9e4b0dd4c71559e7c' } }
  })
  assert.equal(fake.matched, false)
  assert.equal(fake.reason, 'NOT_RECEIVER')
  const empty = resolveIdentity({ item: multiItem, index, person: {} })
  assert.equal(empty.matched, false)
})

test('createIdentityResolver 短时缓存本地映射并在 TTL 后刷新', async () => {
  let loads = 0
  let clock = 1000
  const loadIndex = async () => {
    loads++
    return loads === 1
      ? buildIdentityIndexFromData({ '64eea3d9e4b0dd4c71559e7c': { userId: '100077', name: '严浪' } })
      : buildIdentityIndexFromData({ '64eecd3fe4b07bd2ddbf4a3e': { userId: '100644', name: '马家梅' } })
  }
  const resolver = createIdentityResolver({ loadIndex, ttlMs: 100, now: () => clock })
  const person = { code: 200, data: { openid: '64eea3d9e4b0dd4c71559e7c' } }
  const first = await resolver.resolveIdentityForItem(multiItem, person)
  assert.equal(first.receiverId, '100077')
  const before = loads
  await resolver.resolveIdentityForItem(multiItem, person)
  assert.equal(loads, before)
  clock += 200
  const refreshed = await resolver.resolveIdentityForItem(multiItem, person)
  assert.equal(refreshed.matched, false)
  assert.ok(loads > before)
})

test('createIdentityResolver 不因客户端姓名自动学习 openid 映射（防伪造 person 污染映射文件）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3-identity-'))
  try {
    const file = path.join(dir, 'identity-map.json')
    const store = createFileIdentityStore(file)
    const resolver = createIdentityResolver({ loadIndex: store.loadIndex, learn: store.learn })
    const person = { code: 200, data: { openid: '64eecd3fe4b07bd2ddbf4a3e', name: '马家梅' } }
    const first = await resolver.resolveIdentityForItem(multiItem, person)
    assert.equal(first.matched, false)
    assert.equal(first.reason, 'NAME_ONLY')
    assert.equal(first.suggested.receiverId, '100644')
    // 映射文件保持为空：后续同一 openid 仍不能自动绑定
    const loaded = await loadIdentityMapFile(file)
    assert.equal(loaded.size, 0)
    const second = await resolver.resolveIdentityForItem(multiItem, { code: 200, data: { openid: '64eecd3fe4b07bd2ddbf4a3e' } })
    assert.equal(second.matched, false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
