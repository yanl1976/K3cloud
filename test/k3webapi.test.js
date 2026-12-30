import test from 'node:test'
import assert from 'node:assert/strict'
import { K3WebApi, K3WebApiError } from '../src/k3webapi.js'

function jsonRes(body, { status = 200, cookies = [] } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { getSetCookie: () => cookies },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body) }
  }
}

function makeApi(fetchImpl) {
  return new K3WebApi({
    serverUrl: 'http://k3.local/k3cloud',
    acctId: 'acct1', username: '预设用户', appId: 'app1', appSecret: 'sec1',
    fetchImpl, timeoutMs: 5000
  })
}

test('K3WebApi 登录缓存 Cookie 并调用 ExecuteBillQuery', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts })
    if (url.includes('LoginByAppSecret')) {
      return jsonRes({ LoginResultType: 1 }, { cookies: ['kdservice-sessionid=kd1; path=/', 'ASP.NET_SessionId=asp1; path=/'] })
    }
    return jsonRes([[100077, '严浪', '2001004']])
  }
  const api = makeApi(fetchImpl)
  const rows = await api.executeBillQuery('SEC_User', ['FUSERID', 'FNAME', 'FUSERACCOUNT'], { filter: "FNAME='严浪'" })
  assert.deepEqual(rows, [[100077, '严浪', '2001004']])
  assert.equal(calls.length, 2)
  assert.deepEqual(JSON.parse(calls[0].opts.body).parameters, ['acct1', '预设用户', 'app1', 'sec1', 2052])
  assert.match(calls[1].opts.headers.Cookie, /kdservice-sessionid=kd1/)
  const body = JSON.parse(calls[1].opts.body)
  assert.equal(body.data.FormId, 'SEC_User')
  assert.equal(body.data.FieldKeys, 'FUSERID,FNAME,FUSERACCOUNT')
  assert.equal(body.data.FilterString, "FNAME='严浪'")
  // 第二次查询复用会话
  await api.executeBillQuery('SEC_User', ['FUSERID'])
  assert.equal(calls.filter(c => c.url.includes('LoginByAppSecret')).length, 1)
})

test('K3WebApi 会话过期返回 HTML 时自动重登并重试一次', async () => {
  let loginCount = 0
  let queryCount = 0
  const fetchImpl = async (url) => {
    if (url.includes('LoginByAppSecret')) {
      loginCount++
      return jsonRes({ LoginResultType: 1 }, { cookies: [`kdservice-sessionid=kd${loginCount}; path=/`] })
    }
    queryCount++
    if (queryCount === 1) return jsonRes('<html>login</html>')
    return jsonRes([['ok']])
  }
  const api = makeApi(fetchImpl)
  const rows = await api.executeBillQuery('WF_AssignmentBill', ['FASSIGNID'])
  assert.deepEqual(rows, [['ok']])
  assert.equal(loginCount, 2)
  assert.equal(queryCount, 2)
})

test('K3WebApi 登录失败与查询错误对象抛出可读错误', async () => {
  const badLogin = makeApi(async () => jsonRes({ LoginResultType: 0, Message: '应用密钥错误' }))
  await assert.rejects(() => badLogin.executeBillQuery('X', ['FID']), /应用密钥错误/)

  const errorApi = makeApi(async (url) => {
    if (url.includes('LoginByAppSecret')) return jsonRes({ LoginResultType: 1 }, { cookies: ['kd=1'] })
    return jsonRes([[{ Result: { ResponseStatus: { IsSuccess: false, Errors: [{ Message: '字段 FXXX 不存在' }] } } }]])
  })
  await assert.rejects(
    () => errorApi.executeBillQuery('WF_AssignmentBill', ['FXXX']),
    err => err instanceof K3WebApiError && err.code === 'QUERY_FAILED' && /字段 FXXX 不存在/.test(err.message)
  )
})

test('K3WebApi attachmentDownload 按 StartIndex 分块重组并兼容 Result 包装错误', async () => {
  const calls = []
  const fetchImpl = async (url, opts) => {
    if (url.includes('LoginByAppSecret')) return jsonRes({ LoginResultType: 1 }, { cookies: ['kd=1'] })
    const body = JSON.parse(opts.body)
    calls.push(body.data)
    if (body.data.StartIndex === 0) {
      return jsonRes({ ResponseStatus: { IsSuccess: true }, FileSize: 6, StartIndex: 4, IsLast: false, FileName: 'a.pdf', FilePart: Buffer.from('abcd').toString('base64') })
    }
    return jsonRes({ ResponseStatus: { IsSuccess: true }, FileSize: 6, StartIndex: 6, IsLast: true, FileName: 'a.pdf', FilePart: Buffer.from('ef').toString('base64') })
  }
  const api = makeApi(fetchImpl)
  const file = await api.attachmentDownload('file-1')
  assert.equal(file.buffer.toString('utf8'), 'abcdef')
  assert.equal(file.fileName, 'a.pdf')
  assert.equal(file.fileSize, 6)
  assert.deepEqual(calls.map(c => c.StartIndex), [0, 4])

  const failingApi = makeApi(async (url) => {
    if (url.includes('LoginByAppSecret')) return jsonRes({ LoginResultType: 1 }, { cookies: ['kd=1'] })
    return jsonRes({ Result: { ResponseStatus: { IsSuccess: false }, StartIndex: 0, IsLast: false, FileSize: 0, FilePart: null, Message: '数据库文件信息表中不存在编码为“120199”的文件信息' } })
  })
  await assert.rejects(
    () => failingApi.attachmentDownload('120199'),
    err => err instanceof K3WebApiError && err.code === 'DOWNLOAD_FAILED' && /120199/.test(err.message)
  )
})

test('K3WebApi queryAll 按 StartRow 分页拉取直到不足一页或达到上限', async () => {
  const pages = [[1, 2, 3], [4, 5, 6], [7]]
  const fetchImpl = async (url, opts) => {
    if (url.includes('LoginByAppSecret')) return jsonRes({ LoginResultType: 1 }, { cookies: ['kd=1'] })
    const body = JSON.parse(opts.body)
    const idx = Math.floor(body.data.StartRow / 3)
    return jsonRes(pages[idx] || [])
  }
  const api = makeApi(fetchImpl)
  const rows = await api.queryAll('WF_AssignmentBill', ['FID'], { limit: 100, pageSize: 3 })
  assert.deepEqual(rows, [1, 2, 3, 4, 5, 6, 7])
})
