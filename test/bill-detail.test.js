import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadBillDetailMap, loadBillDetail } from '../src/bill-detail.js'

const MAP_FILE = path.resolve(import.meta.dirname, '..', 'config', 'bill-detail-map.json')

test('单据明细配置已改为标准 WebAPI 覆盖格式（无 SQL）', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  assert.ok(map)
  assert.equal(map.version, 2)
  const def = map.types.PUR_Requisition
  assert.ok(def)
  assert.equal(def.formId, 'PUR_Requisition')
  assert.equal(def.filter, 'FID={keyValue}')
  assert.ok(def.fieldKeys.includes('FBillNo'))
  assert.ok(def.summary.some(s => s.key === 'FApplicationDeptId.FName' && s.label === '申请部门'))
  assert.equal(JSON.stringify(map).includes('Sql'), false)
})

test('loadBillDetail 按配置调用标准 WebAPI，数字 keyValue 生成安全过滤并映射摘要', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  const calls = []
  const webApi = {
    async queryAll(formId, fields, options) {
      calls.push({ formId, fields, options })
      return [[
        115638, 'CGSQ202612250018', 'B', '2026-12-29', '总公司', '', '严浪'
      ]]
    }
  }
  const result = await loadBillDetail({ webApi, map, objectTypeId: 'PUR_Requisition', keyValue: '115638' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].formId, 'PUR_Requisition')
  assert.equal(calls[0].options.filter, 'FID=115638')
  assert.deepEqual(result.summary.map(s => s.label), ['单据编号', '单据状态', '申请日期', '申请组织', '申请人'])
  assert.equal(result.summary.find(s => s.label === '申请人').value, '严浪')
  assert.deepEqual(result.entries, { columns: [], rows: [] })
})

test('loadBillDetail 支持明细列与 entries 单独查询配置', async () => {
  const map = {
    types: {
      DEMO_BILL: {
        label: '演示单',
        formId: 'DEMO_BILL',
        filter: 'FBillNo={billNo}',
        summary: [{ key: 'FBillNo', label: '单据编号' }],
        columns: [{ key: 'FMaterialName', label: '物料名称' }, { key: 'FQty', label: '数量' }]
      },
      SPLIT_BILL: {
        formId: 'SPLIT_BILL',
        fieldKeys: ['FID', 'FBillNo'],
        filter: 'FID={keyValue}',
        summary: [{ key: 'FBillNo', label: '单据编号' }],
        entries: {
          formId: 'SPLIT_BILL_ENTRY',
          fieldKeys: ['FEntryID', 'FQty'],
          filter: 'FID={keyValue}',
          columns: [{ key: 'FEntryID', label: '行号' }, { key: 'FQty', label: '数量' }]
        }
      }
    }
  }
  const calls = []
  const webApi = {
    async queryAll(formId, fields, options) {
      calls.push({ formId, fields, options })
      if (formId === 'DEMO_BILL') return [['NO-1', '螺栓', 2], ['NO-1', '螺母', 4]]
      if (formId === 'SPLIT_BILL') return [[1, 'SP-1']]
      return [[10, 3], [11, 5]]
    }
  }
  const single = await loadBillDetail({ webApi, map, objectTypeId: 'DEMO_BILL', billNo: 'NO-1' })
  assert.equal(calls[0].options.filter, "FBillNo='NO-1'")
  assert.deepEqual(single.entries.columns.map(c => c.label), ['物料名称', '数量'])
  assert.equal(single.entries.rows.length, 2)
  assert.equal(single.entries.rows[1].FMaterialName, '螺母')

  const split = await loadBillDetail({ webApi, map, objectTypeId: 'SPLIT_BILL', keyValue: '77' })
  assert.equal(calls[2].formId, 'SPLIT_BILL_ENTRY')
  assert.equal(calls[2].options.filter, 'FID=77')
  assert.equal(split.entries.rows.length, 2)
  assert.equal(split.entries.rows[0].FQty, '3')
})

test('未配置的单据类型或缺少定位值时返回 null 且不发起查询', async () => {
  const map = await loadBillDetailMap(MAP_FILE)
  let called = false
  const webApi = { async queryAll() { called = true; return [] } }
  assert.equal(await loadBillDetail({ webApi, map, objectTypeId: 'OTHER_BILL', keyValue: '1' }), null)
  assert.equal(await loadBillDetail({ webApi, map, objectTypeId: 'PUR_Requisition', keyValue: '', billNo: '' }), null)
  assert.equal(called, false)
  assert.equal(await loadBillDetailMap(path.join(import.meta.dirname, 'no-such-map.json')), null)
})
