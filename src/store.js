import fs from 'node:fs/promises'
import path from 'node:path'

const RETRY_LIMIT = 5

async function atomicWrite(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  for (let i = 0; i < RETRY_LIMIT; i++) {
    try {
      await fs.writeFile(tmp, content, 'utf8')
      await fs.rename(tmp, file)
      return
    } catch (err) {
      if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err
      await new Promise(r => setTimeout(r, 40 * (i + 1)))
    }
  }
  throw new Error(`写入失败（重试 ${RETRY_LIMIT} 次）：${file}`)
}

export class LocalStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.snapshotFile = path.join(dataDir, 'approval-snapshot.json')
    this.decisionsFile = path.join(dataDir, 'decisions.json')
    this.pushedFile = path.join(dataDir, 'pushed.json')
    this.auditFile = path.join(dataDir, 'audit.jsonl')
    this.writeQueue = Promise.resolve()
  }

  // 快照存在周期同步全量覆盖与入口单条回源合并两种写入，串行化避免互相覆盖
  enqueueWrite(fn) {
    const run = this.writeQueue.then(fn, fn)
    this.writeQueue = run.catch(() => {})
    return run
  }

  async readJson(file, fallback) {
    try {
      return JSON.parse(await fs.readFile(file, 'utf8'))
    } catch (err) {
      if (err.code === 'ENOENT') return fallback
      throw err
    }
  }

  async writeSnapshot(items, snapshotAt = new Date().toISOString()) {
    return this.enqueueWrite(() => atomicWrite(this.snapshotFile, JSON.stringify({ snapshotAt, items }, null, 2)))
  }

  async mergeSnapshotItem(item) {
    if (!item?.assignId) return
    return this.enqueueWrite(async () => {
      const snapshot = await this.readSnapshot()
      if (snapshot.items?.[item.assignId]) return
      const items = { ...(snapshot.items || {}), [item.assignId]: item }
      await atomicWrite(this.snapshotFile, JSON.stringify({ snapshotAt: new Date().toISOString(), items }, null, 2))
    })
  }

  // 实时回源后用最新行覆盖快照项（更新按钮、接收人状态、可操作身份等）
  async replaceSnapshotItem(item) {
    if (!item?.assignId) return
    return this.enqueueWrite(async () => {
      const snapshot = await this.readSnapshot()
      const items = { ...(snapshot.items || {}), [item.assignId]: item }
      const snapshotAt = snapshot.snapshotAt || new Date().toISOString()
      await atomicWrite(this.snapshotFile, JSON.stringify({ snapshotAt, items }, null, 2))
    })
  }

  // 回源确认待办已完成/撤回时从快照移除，后续入口会按“已处理”提示
  async removeSnapshotItem(assignId) {
    const id = String(assignId || '').trim()
    if (!id) return
    return this.enqueueWrite(async () => {
      const snapshot = await this.readSnapshot()
      if (!snapshot.items?.[id]) return
      const items = { ...snapshot.items }
      delete items[id]
      const snapshotAt = snapshot.snapshotAt || new Date().toISOString()
      await atomicWrite(this.snapshotFile, JSON.stringify({ snapshotAt, items }, null, 2))
    })
  }

  async readSnapshot() {
    return this.readJson(this.snapshotFile, { snapshotAt: null, items: {} })
  }

  async readDecisions() {
    return this.readJson(this.decisionsFile, {})
  }

  async writeDecisions(decisions) {
    return this.enqueueWrite(() => atomicWrite(this.decisionsFile, JSON.stringify(decisions, null, 2)))
  }

  // 决策读-改-写串行化：fn 内可校验幂等/令牌并修改 decisions，返回后统一原子写盘。
  // 注意：fn 内不得再调用 enqueueWrite / writeDecisions，否则会自等待死锁。
  async withDecisionsLock(fn) {
    return this.enqueueWrite(async () => {
      const decisions = await this.readDecisions()
      const result = await fn(decisions)
      await atomicWrite(this.decisionsFile, JSON.stringify(decisions, null, 2))
      return result
    })
  }

  async readPushed() {
    return this.readJson(this.pushedFile, {})
  }

  async writePushed(pushed) {
    await atomicWrite(this.pushedFile, JSON.stringify(pushed, null, 2))
  }

  async appendAudit(entry) {
    await fs.mkdir(this.dataDir, { recursive: true })
    await fs.appendFile(this.auditFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8')
  }
}
