(function () {
  const data = JSON.parse(document.getElementById('approval-data').textContent || '{}')
  const approval = data.approval || {}
  const token = data.token || ''
  const apiBase = data.apiBase || ''
  const $ = id => document.getElementById(id)
  const visibleButtons = (approval.buttons || []).filter(b => b.visible)

  document.title = approval.billTitle || '审批'
  $('title').textContent = approval.billTitle || '审批详情'

  // 云之家客户端内嵌 WebView 无法通过 history.back()/window.close() 关闭页面，
  // 改用云之家 JS 桥 qing.call('closeDialog')（映射原生 closeWebView）；普通浏览器走原有返回逻辑。
  let qingConfigured = false
  function getQing() {
    return window.qing && typeof window.qing === 'object' ? window.qing : null
  }
  function configQing() {
    const q = getQing()
    if (qingConfigured || !q || !q.isSupportNativeJsBridge || typeof q.config !== 'function') return false
    qingConfigured = true
    const qs = new URLSearchParams(window.location.search)
    try {
      q.config({
        debug: false,
        auth: false,
        appId: qs.get('appid') || qs.get('client_id') || '',
        token: { type: 'websession', value: qs.get('ticket') || '' },
        jsApiList: ['closeDialog', 'getPersonInfo']
      })
    } catch (err) {}
    return true
  }
  configQing()
  let leaveInFlight = false
  function fallbackLeave() {
    try { if (window.history.length > 1) window.history.back() } catch (err) {}
    setTimeout(() => { try { window.close() } catch (err) {} }, 350)
  }
  // 星空的 closeDialog 插件会先等 getJsBridgeRequestParams 回调（非弹窗打开的普通 WebView 无 callback_id），
  // 可能迟迟不到 closeWebView；直接调用原始 closeWebView 桥接口最稳妥，失败时再兜底 history/window。
  function closeViaQing() {
    const q = window.qing
    if (!q) return false
    try {
      if (typeof q.call === 'function') {
        q.call('closeWebView', {})
        return true
      }
    } catch (err) {}
    try {
      if (q._bridge && typeof q._bridge.call === 'function') {
        q._bridge.call('closeWebView', {})
        return true
      }
    } catch (err) {}
    return false
  }
  function leavePage() {
    if (leaveInFlight) return
    leaveInFlight = true
    configQing()
    let attempts = 0
    const tryClose = () => {
      if (closeViaQing()) {
        // 原生关闭通常即时生效；若桥未响应，1.2 秒后兜底回退
        setTimeout(fallbackLeave, 1200)
        return
      }
      attempts += 1
      if (attempts < 30) setTimeout(tryClose, 100)
      else fallbackLeave()
    }
    tryClose()
  }

  $('back').addEventListener('click', () => {
    if (window.history.length > 1) window.history.back()
    else leavePage()
  })

  // 驳回后流程退回开始节点，星空会给发起人生成「重新提交」待办；中转只承接审核/驳回，
  // 该类页面不展示审批内容与重新提交按钮，直接自动关闭退出。
  if (approval.exitOnly === true) {
    document.title = '正在退出'
    $('title').textContent = '正在退出'
    document.querySelectorAll('main .card').forEach(el => { el.hidden = true })
    $('actions').hidden = true
    const note = document.querySelector('.footnote')
    if (note) note.hidden = true
    showMessage('该单据已退回发起人重新提交，本页将自动关闭', true)
    setTimeout(leavePage, 300)
    return
  }

  const summary = $('summary')
  const info = (approval.billSummary || []).slice()
  if (approval.initiatorName) {
    info.push({ label: '发起人', value: approval.initiatorName })
  }
  if (approval.processed) {
    if (approval.processedLabel) info.push({ label: '处理结果', value: approval.processedLabel })
    if (approval.processedBy) info.push({ label: '处理人', value: approval.processedBy })
  } else if (approval.pendingApprovers && approval.pendingApprovers.length) {
    info.push({ label: '待审批人', value: approval.pendingApprovers.join('、') })
  }
  for (const row of info) {
    const value = row.value == null ? '' : String(row.value)
    if (!value.trim()) continue
    const dt = document.createElement('dt')
    dt.textContent = row.label
    const dd = document.createElement('dd')
    dd.textContent = value
    summary.append(dt, dd)
  }

  const entries = approval.billEntries
  if (entries && entries.columns && entries.columns.length) {
    $('entries-card').hidden = false
    const table = $('entries')
    const thead = document.createElement('thead')
    const tr = document.createElement('tr')
    for (const col of entries.columns) {
      const th = document.createElement('th')
      th.textContent = col.label || col.key
      tr.append(th)
    }
    thead.append(tr)
    const tbody = document.createElement('tbody')
    for (const row of entries.rows || []) {
      const r = document.createElement('tr')
      for (const col of entries.columns) {
        const td = document.createElement('td')
        td.textContent = row[col.key] == null ? '' : String(row[col.key])
        r.append(td)
      }
      tbody.append(r)
    }
    table.append(thead, tbody)
  }

  const attachments = Array.isArray(approval.attachments) ? approval.attachments : []
  if (attachments.length) {
    $('attachments-card').hidden = false
    const ul = $('attachments')
    for (const att of attachments) {
      const id = String(att.attId || '')
      if (!id) continue
      const li = document.createElement('li')
      const link = document.createElement('a')
      link.href = `${apiBase}/api/approval/${encodeURIComponent(token)}/attachment/${encodeURIComponent(id)}`
      link.target = '_blank'
      link.rel = 'noopener'
      link.textContent = att.name || id
      li.append(link)
      if (att.kind === 'image') {
        const img = document.createElement('img')
        img.src = link.href
        img.alt = att.name || id
        img.className = 'attachment-thumb'
        img.loading = 'lazy'
        li.append(img)
      }
      ul.append(li)
    }
  }

  if (approval.trace && approval.trace.length) {
    $('trace-card').hidden = false
    const ul = $('trace')
    for (const t of approval.trace) {
      const li = document.createElement('li')
      li.textContent = [t.node, t.approver, t.action, t.opinion, t.time].filter(Boolean).join(' · ')
      ul.append(li)
    }
  }

  function compactText(text) {
    return String(text || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200)
  }

  function showMessage(text, ok) {
    const box = $('message')
    box.hidden = false
    box.className = 'message ' + (ok ? 'ok' : 'err')
    box.textContent = text
  }

  if (approval.processed) {
    const opinionCard = $('opinion-card')
    if (opinionCard) opinionCard.hidden = true
  }

  // 多接收人（或签/串行会签/并行会签）：优先通过云之家 JS 桥自动识别当前登录用户，
  // 识别成功直接绑定本人身份提交；桥不可用或未映射时回退页面手动选择本人身份。
  const receiverStates = Array.isArray(approval.receiverStates) ? approval.receiverStates : []
  const eligibleIds = Array.isArray(approval.eligibleReceiverIds)
    ? approval.eligibleReceiverIds.map(id => String(id))
    : []
  const multiReceiver = receiverStates.length > 1 ||
    ['or', 'countersign_serial', 'countersign_parallel'].includes(approval.approvalMode)
  const STATE_TEXT = { active: '待处理', waiting: '等待前序会签', done: '已提交', skipped: '已跳过' }
  const ACTION_TEXT = { Consent: '同意', Reject: '驳回' }
  function receiverStateLabel(st) {
    let text = STATE_TEXT[st.state] || ''
    if (st.state === 'done' && ACTION_TEXT[st.actionResult]) text += `·${ACTION_TEXT[st.actionResult]}`
    return text
  }
  let selectedReceiverId = ''
  let identityPending = multiReceiver && !approval.processed
  let identityBlocked = ''
  const identityCard = $('identity-card')
  const identityTitle = $('identity-title')
  const identityTip = $('identity-tip')
  const identityList = $('identities')

  function renderIdentityPicker(tipText) {
    identityCard.hidden = false
    identityTitle.textContent = '选择本人身份'
    identityTip.textContent = tipText || '请选择您的姓名，审批将以所选身份提交'
    identityList.textContent = ''
    const selectableIds = receiverStates
      .filter(st => eligibleIds.includes(String(st.receiverId)) && st.state !== 'done' && st.state !== 'skipped')
      .map(st => String(st.receiverId))
    if (!selectableIds.length) {
      const tip = document.createElement('div')
      tip.className = 'identity-tip'
      tip.textContent = '当前没有可操作的审批身份（可能已提交或尚未轮到），请返回云之家待办列表重新进入。'
      identityList.append(tip)
    }
    for (const st of receiverStates) {
      const id = String(st.receiverId || '')
      const selectable = selectableIds.includes(id)
      const label = document.createElement('label')
      label.className = 'identity-item' + (selectable ? '' : ' disabled')
      const input = document.createElement('input')
      input.type = 'radio'
      input.name = 'receiver'
      input.value = id
      input.disabled = !selectable
      input.addEventListener('change', () => {
        selectedReceiverId = id
        identityList.querySelectorAll('.identity-item').forEach(el => el.classList.remove('checked'))
        label.classList.add('checked')
      })
      const name = document.createElement('span')
      name.className = 'identity-name'
      name.textContent = st.name || id
      const state = document.createElement('span')
      state.className = 'identity-state ' + (st.state || '')
      state.textContent = receiverStateLabel(st)
      label.append(input, name, state)
      identityList.append(label)
      // 仅剩一个可操作身份时自动选中（如串行会签当前轮到某一人）
      if (selectableIds.length === 1 && selectable) {
        input.checked = true
        selectedReceiverId = id
        label.classList.add('checked')
      }
    }
  }

  function renderDetectedIdentity(result) {
    identityCard.hidden = false
    identityTitle.textContent = '当前审批人'
    identityTip.textContent = '已根据云之家登录身份自动识别'
    identityList.textContent = ''
    const st = receiverStates.find(s => String(s.receiverId) === String(result.receiverId)) || {}
    const name = result.name || st.name || String(result.receiverId || '')
    if (result.eligible) {
      const row = document.createElement('div')
      row.className = 'identity-item checked'
      const who = document.createElement('span')
      who.className = 'identity-name'
      who.textContent = name
      const state = document.createElement('span')
      state.className = 'identity-state active'
      state.textContent = '本人 · 审批将以该身份提交'
      row.append(who, state)
      identityList.append(row)
    } else {
      const label = receiverStateLabel(st)
      identityBlocked = label
        ? `当前身份 ${name} 的状态为「${label}」，暂不可提交审批`
        : `当前身份 ${name} 不在可操作状态，暂不可提交审批`
      const tip = document.createElement('div')
      tip.className = 'identity-tip'
      tip.textContent = identityBlocked
      identityList.append(tip)
      actions.querySelectorAll('button').forEach(b => { b.disabled = true })
    }
  }

  function requestCloudPerson() {
    return new Promise(resolve => {
      const q = getQing()
      if (!q || !q.isSupportNativeJsBridge) return resolve(null)
      let settled = false
      let attempts = 0
      const finish = value => { if (!settled) { settled = true; resolve(value) } }
      setTimeout(() => finish(null), 3000)
      const invoke = () => {
        if (typeof q.call !== 'function') {
          if (attempts++ < 20) { setTimeout(invoke, 50); return }
          return finish(null)
        }
        configQing()
        try {
          q.call('getPersonInfo', {
            success: res => finish(res),
            error: () => finish(null)
          })
        } catch (err) { finish(null) }
      }
      invoke()
    })
  }

  async function autoDetectIdentity() {
    if (!identityPending) return
    identityCard.hidden = false
    identityTitle.textContent = '当前审批人'
    identityTip.textContent = '正在识别您的云之家身份…'
    identityList.textContent = ''
    try {
      const person = await requestCloudPerson()
      let result = null
      if (person && person.success !== false && Number(person.code || 200) !== 404) {
        const resp = await fetch(`${apiBase}/api/approval/identity`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, person })
        })
        if (resp.ok) result = await resp.json().catch(() => null)
      }
      if (result && result.matched) {
        selectedReceiverId = result.eligible ? String(result.receiverId) : ''
        renderDetectedIdentity(result)
      } else {
        const hintName = result && result.suggested && result.suggested.name ? String(result.suggested.name) : ''
        renderIdentityPicker(hintName
          ? `未能自动识别您的云之家身份（姓名可能为「${hintName}」），请选择本人身份`
          : '未能自动识别您的云之家身份，请选择本人身份')
      }
    } catch (err) {
      renderIdentityPicker('未能自动识别您的云之家身份，请选择本人身份')
    } finally {
      identityPending = false
    }
  }

  const actions = $('actions')
  if (multiReceiver && !approval.processed) autoDetectIdentity()
  // 已处理待办（或签他人已审/会签完成）：不显示可操作按钮，底部只读显示「已审核/已驳回」
  if (approval.processed) {
    const done = document.createElement('button')
    done.type = 'button'
    done.className = 'btn-done'
    done.textContent = approval.processedLabel || '已处理'
    done.disabled = true
    actions.append(done)
    return
  }
  if (!visibleButtons.length && approval.actionNotice) showMessage(approval.actionNotice, false)
  for (const btn of visibleButtons) {
    const el = document.createElement('button')
    el.type = 'button'
    el.className = btn.key === 'Reject' ? 'btn-warn' : 'btn-primary'
    el.textContent = btn.text || btn.key
    el.addEventListener('click', async () => {
      if (identityPending) {
        showMessage('正在识别您的云之家身份，请稍候再试', false)
        return
      }
      if (identityBlocked) {
        showMessage(identityBlocked, false)
        return
      }
      if (multiReceiver && !selectedReceiverId) {
        showMessage(eligibleIds.length ? '请先选择本人身份，再提交审批' : '当前没有可操作的审批身份，请返回云之家待办列表重新进入', false)
        return
      }
      actions.querySelectorAll('button').forEach(b => b.disabled = true)
      try {
        const payload = { token, actionResult: btn.key, disposition: $('opinion').value.trim() }
        if (selectedReceiverId) payload.receiverId = selectedReceiverId
        const resp = await fetch(`${apiBase}/api/approval/decision`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })
        const raw = await resp.text()
        let json = null
        try { json = JSON.parse(raw) } catch (err) {}
        if (!resp.ok) {
          const msg = json?.error?.message || (compactText(raw) ? `提交失败（HTTP ${resp.status}）：${compactText(raw)}` : `提交失败（HTTP ${resp.status}）`)
          throw new Error(msg)
        }
        if (!json) throw new Error(`服务返回非 JSON 响应：${compactText(raw) || '（空响应）'}`)
        showMessage(json.status === 'dry_run' ? '已记录审批结论（dry_run 模式，未向星空实发）' : '审批已提交', true)
        // 审批完成后自动关闭当前页并退回云之家上一页
        setTimeout(leavePage, 900)
      } catch (err) {
        showMessage(err.message, false)
        actions.querySelectorAll('button').forEach(b => b.disabled = false)
      }
    })
    actions.append(el)
  }
})()
