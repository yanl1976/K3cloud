import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadBillDetailMap, loadBillDetail } from '../src/bill-detail.js'

const MAP_FILE = path.resolve(import.meta.dirname, '..', 'config', 'bill-detail-map.json')

test('单据明细配置已包含采购申请单头与明细 SQL', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  const def = map?.types?.PUR_Requisition
  assert.ok(def)
  assert.match(def.headerSql, /WHERE h\.FID = @keyValue/)
  assert.match(def.entriesSql, /WHERE e\.FID = @keyValue/)
  assert.ok(def.columns.some(c => c.key === 'materialName' && c.label === '物料名称'))
  assert.ok(def.summary.some(s => s.key === 'note' && s.label === '备注'))
})

test('loadBillDetail 按配置生成摘要与明细，trim 空值并参数化数字 keyValue', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  const calls = []
  const dbQuery = async (sqlText, params) => {
    calls.push({ sqlText, params })
    if (sqlText.includes('FROM T_PUR_Requisition h')) {
      return [{ billTypeName: '费用', applyDate: '2026-12-29', applyOrg: '总公司', applyDept: '', applicant: '', note: ' 服务器维修 ' }]
    }
    return [
      { materialNo: '13020000013', materialName: '设备维修', spec: ' ', qty: 1, unit: '项', arrivalDate: '2026-12-31', price: 0, amount: 0, projectNo: 'TFSC-2026', projectName: '项目A', note: '服务器维修' }
    ]
  }
  const result = await loadBillDetail({ dbQuery, map, objectTypeId: 'PUR_Requisition', keyValue: '115638' })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].params.keyValue, 115638)
  assert.equal(typeof calls[0].params.keyValue, 'number')
  assert.deepEqual(result.summary.map(s => s.label), ['单据类型', '申请日期', '申请组织', '备注'])
  assert.equal(result.summary.find(s => s.label === '备注').value, '服务器维修')
  assert.deepEqual(result.entries.columns.map(c => c.key).slice(0, 3), ['materialNo', 'materialName', 'spec'])
  assert.equal(result.entries.rows.length, 1)
  assert.equal(result.entries.rows[0].spec, '')
  assert.equal(result.entries.rows[0].qty, '1')
})

test('未配置的单据类型或空 keyValue 返回 null', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  let called = false
  const dbQuery = async () => { called = true; return [] }
  assert.equal(await loadBillDetail({ dbQuery, map, objectTypeId: 'OTHER_BILL', keyValue: '1' }), null)
  assert.equal(await loadBillDetail({ dbQuery, map, objectTypeId: 'PUR_Requisition', keyValue: '' }), null)
  assert.equal(called, false)
  assert.equal(await loadBillDetailMap(path.join(import.meta.dirname, 'no-such-map.json')), null)
})
