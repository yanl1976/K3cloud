import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { DEFAULT_PROXY_PATHS, matchValidationPath, proxyValidationRequest } from '../src/validation-proxy.js'

test('校验白名单仅匹配精确的星空 ServiceFacade 路径，忽略大小写与尾斜杠', () => {
  const target = DEFAULT_PROXY_PATHS[0]
  assert.equal(matchValidationPath(target), true)
  assert.equal(matchValidationPath(target.toUpperCase()), true)
  assert.equal(matchValidationPath(`${target}/`), true)
  assert.equal(matchValidationPath('/K3cloud/'), false)
  assert.equal(matchValidationPath('/K3cloud/Kingdee.BOS.WebApi.ServicesStub.AuthService.ValidateUser.common.kdsvc'), true)
  assert.equal(matchValidationPath('/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.DataCenterService.GetProductVersion.common.kdsvc'), true)
  assert.equal(matchValidationPath('/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.Account.AccountService.Login.common.kdsvc'), false)
})

test('白名单代理透传查询参数、请求体与响应，并过滤 hop-by-hop 头', async () => {
  const upstream = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/json', 'x-k3-mock': 'yes', 'connection': 'close' })
      res.end(JSON.stringify({
        url: req.url,
        method: req.method,
        host: req.headers.host,
        body: Buffer.concat(chunks).toString('utf8')
      }))
    })
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const port = upstream.address().port
  try {
    const result = await proxyValidationRequest({
      targetBase: `http://127.0.0.1:${port}`,
      reqPath: DEFAULT_PROXY_PATHS[0],
      reqQuery: { ver: '1.0' },
      method: 'POST',
      headers: { host: 'www.tedri.cn:5993', 'x-test': '1', 'accept-encoding': 'gzip' },
      body: Buffer.from('{"dbid":"test"}')
    })
    assert.equal(result.status, 201)
    assert.equal(result.headers['x-k3-mock'], 'yes')
    assert.equal(result.headers.connection, undefined)
    const parsed = JSON.parse(result.body.toString('utf8'))
    assert.equal(parsed.method, 'POST')
    assert.equal(parsed.host, `127.0.0.1:${port}`)
    assert.equal(parsed.body, '{"dbid":"test"}')
    assert.equal(parsed.url, `/k3cloud${DEFAULT_PROXY_PATHS[0].replace(/^\/k3cloud/i, '')}?ver=1.0`)
  } finally {
    await new Promise(resolve => upstream.close(resolve))
  }
})

test('目标地址已含 /k3cloud 前缀时不重复拼接', async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ url: req.url }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const port = upstream.address().port
  try {
    const result = await proxyValidationRequest({
      targetBase: `http://127.0.0.1:${port}/k3cloud`,
      reqPath: DEFAULT_PROXY_PATHS[0],
      reqQuery: { ver: '1.0' }
    })
    const parsed = JSON.parse(result.body.toString('utf8'))
    assert.equal(parsed.url, `/k3cloud${DEFAULT_PROXY_PATHS[0].replace(/^\/k3cloud/i, '')}?ver=1.0`)
  } finally {
    await new Promise(resolve => upstream.close(resolve))
  }
})
