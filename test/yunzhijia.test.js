import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { LocalStore } from '../src/store.js'
import { verifyToken } from '../src/token.js'
import { buildUserMap, buildUserMapFromIdentityIndex, loadUserMap } from '../src/yunzhijia/mapping.js'
import { buildMessages, pushMessages } from '../src/yunzhijia/messenger.js'
import { YunzhijiaClient } from '../src/yunzhijia/client.js'

const SECRET = 'test-secret-for-yunzhijia-message-module-0123456789'

async function tempStore() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3cloud-yzj-'))
  const store = new LocalStore(dir)
  return { store, dir }
}

const sampleItems = {
  'assign-1': {
    assignId: 'assign-1',
    procInstId: 'proc-1',
    billNo: 'CGSQ202612250018',
    factName: '一级审批',
    objectTypeId: 'PUR_Requisition',
    initiatorName: '严浪',
    receiverIds: ['100077', '100644'],
    receiverUsers: { '100077': '严浪', '100644': '马家梅' }
  }
}

test('buildUserMap 优先使用 FOPENID（与云之家推送日志 Users 同格式）过滤空值', () => {
  const map = buildUserMap([
    { FUSERID: 100077, FEID: 25450288, FOPENID: '64eea3d9e4b0dd4c71559e7c', FUSERNAMECN: '严浪' },
    { FUSERID: 100644, FEID: 25450289, FOPENID: '', FUSERNAMECN: '罗小琴' },
    { FUSERID: '', FEID: 1, FOPENID: 'abcdef', FUSERNAMECN: '无效' }
  ])
  assert.equal(map.size, 2)
  assert.equal(map.get('100077').yzjId, '64eea3d9e4b0dd4c71559e7c')
  assert.equal(map.get('100644').yzjId, '25450289')
})

test('loadUserMap 从本地 identity-map.json 构建 FUSERID→云之家标识映射，可选通讯录接口按姓名补全', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'k3-user-map-'))
  try {
    const file = path.join(dir, 'identity-map.json')
    await fs.writeFile(file, JSON.stringify({
      '64eea3d9e4b0dd4c71559e7c': { userId: '100077', name: '严浪' }
    }), 'utf8')
    const map = await loadUserMap({ file })
    assert.equal(map.get('100077').yzjId, '64eea3d9e4b0dd4c71559e7c')
    assert.equal(map.get('100077').name, '严浪')

    const fromIndex = buildUserMapFromIdentityIndex(new Map([
      ['64eea3d9e4b0dd4c71559e7c', { userId: '100077', name: '严浪' }]
    ]))
    assert.equal(fromIndex.size, 1)

    const apiClient = {
      async searchUser(name) {
        return name === '马家梅' ? [{ openid: '64eecd3fe4b07bd2ddbf4a3e', name: '马家梅', mobile: '13800000000' }] : []
      }
    }
    const withApi = await loadUserMap({ file, apiClient, receivers: [{ receiverId: '100644', name: '马家梅' }] })
    assert.equal(withApi.get('100644').openId, '64eecd3fe4b07bd2ddbf4a3e')
    assert.equal(withApi.get('100644').source, 'yunzhijia-contact-api')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('buildMessages 为每位审批人签发绑定身份的一次性令牌链接，并收集未映射人员', () => {
  const map = buildUserMap([
    { FUSERID: 100077, FEID: 25450288, FOPENID: '64eea3d9e4b0dd4c71559e7c', FUSERNAMECN: '严浪' }
  ])
  const nowSec = 1800000000
  const { messages, unmapped } = buildMessages({
    items: sampleItems,
    userMap: map,
    tokenSecret: SECRET,
    publicBaseUrl: 'https://bridge.example.com/',
    ttlSeconds: 86400,
    nowSec
  })
  assert.equal(messages.length, 1)
  assert.equal(unmapped.length, 1)
  assert.equal(unmapped[0].receiverId, '100644')
  const m = messages[0]
  assert.equal(m.yzjId, '64eea3d9e4b0dd4c71559e7c')
  assert.equal(m.sourceId, 'assign-1')
  assert.equal(m.status, 'todo')
  assert.ok(m.url.startsWith('https://bridge.example.com/a/'))
  const token = m.url.split('/a/')[1]
  const v = verifyToken(token, SECRET, nowSec)
  assert.equal(v.ok, true)
  assert.equal(v.payload.assignId, 'assign-1')
  assert.equal(v.payload.receiverId, '100077')
  assert.equal(v.payload.jti, m.jti)
  assert.equal(v.payload.exp, nowSec + 86400)
})

test('pushMessages dry_run 不调用云之家 API，按 assignId:receiverId 幂等跳过', async () => {
  const { store, dir } = await tempStore()
  try {
    await store.writeSnapshot(sampleItems)
    const userMap = buildUserMap([
      { FUSERID: 100077, FEID: 25450288, FOPENID: '64eea3d9e4b0dd4c71559e7c', FUSERNAMECN: '严浪' }
    ])
    let sent = false
    const client = { isConfigured: () => true, messagePath: '/x', sendMessage: async () => { sent = true } }
    const first = await pushMessages({
      store, userMap, tokenSecret: SECRET, publicBaseUrl: 'http://127.0.0.1:3100',
      mode: 'dry_run', limit: 10, client
    })
    assert.equal(first.mode, 'dry_run')
    assert.equal(first.readyCount, 1)
    assert.equal(first.messages[0].url.includes('/a/'), true)
    assert.equal(sent, false)
    assert.deepEqual(await store.readPushed(), {})

    const second = await pushMessages({
      store, userMap, tokenSecret: SECRET, publicBaseUrl: 'http://127.0.0.1:3100',
      mode: 'dry_run', limit: 10, force: true, client
    })
    assert.equal(second.readyCount, 1)
    assert.equal((await fs.readFile(store.auditFile, 'utf8')).includes('"event":"message_dry_run"'), true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('pushMessages live 使用绑定身份的 URL 发送消息并写推送记录，路径未确认时拒绝', async () => {
  const { store, dir } = await tempStore()
  try {
    await store.writeSnapshot(sampleItems)
    const userMap = buildUserMap([
      { FUSERID: 100077, FEID: 25450288, FOPENID: '64eea3d9e4b0dd4c71559e7c', FUSERNAMECN: '严浪' }
    ])
    const calls = []
    const client = {
      isConfigured: () => true,
      messagePath: '/gateway/message/send',
      sendMessage: async (payload) => { calls.push(payload); return { ok: true } }
    }
    await assert.rejects(
      () => pushMessages({
        store, userMap, tokenSecret: SECRET, publicBaseUrl: 'https://bridge.example.com',
        mode: 'live', client: { ...client, messagePath: '' }
      }),
      /YUNZHIJIA_MESSAGE_PATH/
    )
    const res = await pushMessages({
      store, userMap, tokenSecret: SECRET, publicBaseUrl: 'https://bridge.example.com',
      mode: 'live', client
    })
    assert.equal(res.ok, true)
    assert.equal(res.sent, 1)
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].users, ['64eea3d9e4b0dd4c71559e7c'])
    assert.equal(calls[0].sourceType, 'wf')
    assert.equal(calls[0].sourceId, 'assign-1')
    assert.ok(calls[0].url.startsWith('https://bridge.example.com/a/'))
    const pushed = await store.readPushed()
    assert.ok(pushed['assign-1:100077'])
    const again = await pushMessages({
      store, userMap, tokenSecret: SECRET, publicBaseUrl: 'https://bridge.example.com',
      mode: 'live', client
    })
    assert.equal(again.sent, 0)
    assert.equal(again.skipped, 1)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('YunzhijiaClient 遇 timestamp 失效按响应头 Date 校准并重试，缓存 token', async () => {
  let realNow = 1700000000000
  let calls = 0
  const fetchImpl = async (url, options) => {
    if (url.includes('getAccessToken')) {
      calls++
      const body = JSON.parse(options.body)
      if (calls === 1) {
        return {
          ok: true,
          headers: { get: k => k.toLowerCase() === 'date' ? new Date(realNow).toUTCString() : null },
          text: async () => JSON.stringify({ errorCode: 11003018, error: 'timestamp已失效' })
        }
      }
      assert.equal(body.timestamp, realNow)
      return {
        ok: true,
        headers: { get: () => null },
        text: async () => JSON.stringify({ data: { accessToken: 'tk-123', expireIn: 7200 } })
      }
    }
    assert.ok(url.includes('accessToken=tk-123'))
    return { ok: true, text: async () => JSON.stringify({ errorCode: 0 }) }
  }
  const client = new YunzhijiaClient({
    apiBase: 'https://www.yunzhijia.com',
    appId: 'app', appSecret: 'sec', eid: 'eid',
    messagePath: '/gateway/message/send',
    fetchImpl,
    now: () => realNow - 8000
  })
  const token = await client.getToken('team')
  assert.equal(token, 'tk-123')
  assert.equal(client.clockOffset, 8000)
  assert.equal(await client.getToken('team'), 'tk-123')
  assert.equal(calls, 2)
  const res = await client.sendMessage({ title: 't' })
  assert.equal(res.ok, true)
})

test('YunzhijiaClient 通讯录接口带 Bearer token 调用 searchUser/getPersonInfos', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    calls.push({ url, options })
    if (url.includes('/gateway/openorg/contacts/searchUser')) {
      return { ok: true, text: async () => JSON.stringify({ errorCode: 0, data: [{ openid: '64eecd3fe4b07bd2ddbf4a3e', name: '马家梅' }] }) }
    }
    if (url.includes('/gateway/openimport/contacts/getPersonInfos')) {
      return { ok: true, text: async () => JSON.stringify({ errorCode: 0, data: { persons: [{ openid: '64eecd3fe4b07bd2ddbf4a3e', name: '马家梅', mobile: '13800000000' }] } }) }
    }
    throw new Error(`unexpected ${url}`)
  }
  const client = new YunzhijiaClient({ apiBase: 'https://www.yunzhijia.com', contactToken: 'contact-tk', fetchImpl })
  const users = await client.searchUser('马家梅')
  assert.equal(users.length, 1)
  assert.equal(users[0].openid, '64eecd3fe4b07bd2ddbf4a3e')
  assert.equal(calls[0].options.headers.Authorization, 'Bearer contact-tk')
  const infos = await client.getPersonInfos(['64eecd3fe4b07bd2ddbf4a3e'])
  assert.equal(infos[0].mobile, '13800000000')
})
