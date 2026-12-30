import sql from 'mssql'
import { dbConfig, assertAllowedDbHost } from './config.js'

let poolPromise = null

export function getPool() {
  if (!poolPromise) {
    const cfg = dbConfig()
    assertAllowedDbHost(cfg.server)
    poolPromise = new sql.ConnectionPool(cfg).connect().catch(err => {
      poolPromise = null
      throw err
    })
  }
  return poolPromise
}

export async function query(sqlText, params = {}) {
  const pool = await getPool()
  const req = pool.request()
  for (const [name, value] of Object.entries(params)) {
    req.input(name, value)
  }
  const result = await req.query(sqlText)
  return result.recordset || []
}

export async function closePool() {
  if (poolPromise) {
    const pool = await poolPromise
    await pool.close()
    poolPromise = null
  }
}
