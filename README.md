# 金蝶星空审批中间件（零星空二开）

解决私有化星空通过公网端口映射与云之家通信的安全风险：**星空撤销全部公网端口映射**，云之家内嵌链接改为中间件一次性短时效令牌；中间件自持当前在审单据 JSON 快照与「中间件—业务单据映射」，复刻极简审批页；审批结论由中间件按星空原生移动审批协议代发，由星空自己的工作流引擎执行。**星空侧零代码改动、零插件、零自定义 WebAPI。**

分析依据见 `docs/审批中间件-业务单据映射与流程分析.md`（尤其 4.3.4 节）。

## 架构

```
星空标准 WebAPI(ExecuteBillQuery: WF_AssignmentBill/HisBill/EndHis/MyProcInst) + xmobile 只读 LoadData
      → 中间件映射快照（SQL 已停用）
  星空协同云配置 FCloudServiceHost 指向中转（保留协同云消息 + 轻应用待办通知勾选）
      → 云之家消息卡片点击同形链接 /K3Cloud/mobile/k3cloud.html?entryrole=XT&appid=10681&...&pkId=<FASSIGNID>&acctid=...
      → 中转入口按 pkId 查快照，签发一次性令牌并 302 到同形变形链接（+bridge_token）
      → 复刻审批页(只渲染本地 JSON，不回连星空公网)
           │ POST /api/approval/decision
           └─ 回写适配器：官方免登 → xmobile 原生 ButtonClick 代发
                                 → 星空工作流引擎执行
```

## 运行

```bash
npm install
cp .env.example .env.middleware   # 填写 TOKEN_SECRET 等中间件专属项，勿改动既有 .env
npm run sync                      # 首次同步在审待办快照（只读允许的测试库）
npm start
npm run test-link [assignId]      # 生成云之家内嵌样式的测试链接（一次性令牌，不连接星空）
npm run entry-test [assignId]      # 模拟星空消息入口点击，输出 302 一次性令牌链接（不连接星空）
npm run push-messages -- --limit=10   # 备选方案 B：生成云之家待办消息 JSON（默认 dry_run）
npm test
```

**SQL 已停用**：运行时不再读取 `DB_*` 连接数据库（`src/db.js` 与 `mssql` 依赖已移除）。待办/已办列表与单据头明细通过星空标准 WebAPI `AuthService.LoginByAppSecret` + `DynamicFormService.ExecuteBillQuery` 获取；按钮/审批轨迹/附件列表/明细通过 xmobile 只读 `LoadData` 获取。`.env` 中划定的边界主机（原第 71–72 行，内容原样保留）仍由 `src/config.js` 硬拦截，未授权不得访问、探测或篡改。

## 关键环境变量

| 变量 | 说明 |
|---|---|
| `TOKEN_SECRET` | 一次性令牌 HMAC 密钥，≥32 字符随机值 |
| `TOKEN_TTL_SECONDS` | 令牌有效期（默认 300 秒） |
| `PUBLIC_BASE_URL` | 云之家可访问的中间件 HTTP/HTTPS 根地址，同时填入星空 `BOS_XunTongConfig.FCloudServiceHost` |
| `K3_PUBLIC_PATH_PREFIX` | 星空拼消息链接的路径前缀（默认 `/K3Cloud`，中转入口据此识别） |
| `K3_SERVER_URL` / `K3_ACCT_ID` / `K3_APP_ID` / `K3_APP_SECRET` / `K3_USERNAME` | 星空移动平台官方免登参数（内网地址）；`K3_USERNAME` 为集成用户，用于标准 WebAPI 登录与 xmobile 只读加载，真实回写按待办接收人 `FNAME` 动态签名 |
| `K3_WEBAPI_PAGE_SIZE` / `K3_WEBAPI_TIMEOUT_MS` | 标准 WebAPI 分页大小（默认 2000）与超时（默认 30000ms） |
| `XMOBILE_CACHE_TTL_MS` | xmobile 只读加载短 TTL 缓存（默认 15000ms，页面渲染/身份识别/提交前回源复用） |
| `IDENTITY_MAP_FILE` | 云之家 openid → 星空 FUSERID 本地映射文件（默认 `DATA_DIR/identity-map.json`，仅运维维护；不再按客户端姓名自动学习） |
| `INTERNAL_ALLOWED_CIDRS` | 可选：`/api/internal/*` 允许的直连来源白名单（IP/CIDR 逗号分隔）；留空表示仅回环与私网直连，带公网反代头或公网 Host 的请求一律 403 |
| `VALIDATION_PROXY_RATE_LIMIT` / `VALIDATION_PROXY_MAX_BODY_BYTES` | 校验白名单代理限制：单 IP 每分钟次数（默认 60）与请求体上限（默认 65536 字节） |
| `YUNZHIJIA_CONTACT_TOKEN` / `YUNZHIJIA_CONTACT_SCOPE` | 可选：云之家通讯录只读接口凭据（需后台开通通讯录权限）；未配置时仅用本地映射文件 |
| `APPROVAL_WRITE_MODE` | `dry_run`（默认，仅记录待发报文）或 `live`（真实提交） |
| `XMOBILE_PROTOCOL_FILE` | 经抓包确认的原生 xmobile 多步协议模板路径（`config/xmobile-protocol.json`） |
| `MESSAGE_TOKEN_TTL_SECONDS` | 云之家消息内一次性令牌有效期（默认 86400 秒，一次性消费且绑定接收人） |
| `SYNC_INTERVAL_MS` / `SYNC_LIMIT` | 待办快照同步周期（默认 60000ms）与单次最大条数；正式库待办 3290 条，生产设 `SYNC_LIMIT=10000` 覆盖全部在审待办，避免旧单被截断 |
| `YUNZHIJIA_APP_ID` / `YUNZHIJIA_APP_SECRET` / `YUNZHIJIA_EID`(或 `YUNZHIJIA_ECP_ID`) | 复用既有 `.env` 的云之家开放平台凭据 |
| `YUNZHIJIA_MESSAGE_PATH` | 云之家消息发送 API 路径；未现场确认前 `live` 拒绝发送 |
| `YUNZHIJIA_PUSH_MODE` | CLI 推送模式，默认 `dry_run`；`live` 需已确认 API 路径 |

### 复刻审批页内容与交互

- **摘要**：单据编号、流程名称、流程编号、当前节点、发起人、待审批人；xmobile 只读 `LoadData` 提供的单据头字段（如申请部门、单据类型等）自动补入摘要（空值不显示）。
- **明细**：默认由 xmobile 只读 `LoadData`（`loadBillDetaileList`）提供单据头/明细表；对移动表单无明细的单据类型，在 `config/bill-detail-map.json` 按 `FObjectTypeId` 配置标准 WebAPI 覆盖（`formId`/`fieldKeys`/`filter`/`summary`/`columns` 或 `entries` 单独查询，`filter` 支持 `{keyValue}`/`{billNo}` 占位并做转义）。当前已配置 `PUR_Requisition` 表头字段（明细仍由 xmobile 提供）；新增类型前需用只读 `ExecuteBillQuery` 实测字段有效。
- **附件**：`loadBillAttachmentList` 的图片/文件列表展示在「附件」卡片，点击经 `GET /api/approval/:token/attachment/:attId` 下载：验签后按 `BOS_Attachment(FID)` 校验附件归属当前单据（单据编号/单据类型/FInterID），优先标准 `AttachmentDownLoad(FFileId)` 4MB 分块下载，数据库存储（`FFileStorage='0'`）或标准接口失败时回退原生 `XMobileAttachmentHandler.ashx?method=getfile&attid=<FID>`。`FIsAllowDownload` 不参与拒绝（实测星空标准下载、xmobile `getfile` 与 xmobile 附件模板均不校验该字段）。
- **操作**：页面不再重复显示「审批项」单选，仅保留底部「审核通过 / 驳回重审」按钮与审批意见输入；提交成功后约 0.9 秒自动关闭当前页并退回云之家上一页——云之家内嵌 WebView 中调用官方 JS 桥 `qing.call('closeDialog')`（原生 `closeWebView`），普通浏览器或桥不可用时回退 `history.back()` →（1.2 秒兜底）`window.close()`。CSP 已放行 `https://static.yunzhijia.com`（`script-src`/`connect-src`）及 `xuntong:`/`cloudhub:`（`frame-src`）供云之家 JS 桥加载。
- **驳回重审（Reject）**：复现星空原生驳回弹窗的必要步骤——弹窗 `LoadData` 含「下一步处理人」控件 `FHANDLERENTITY` 时，先 `InvokeControlMethod SelectRows [[0]]` 选中首行候选，再在 `Submit` 的 `pparams` 首项提交 `{"FHANDLERENTITY":{"fieldKey":"Selected","row":0,"selRows":"0","isClientNewRow":false,"clientNewRows":""}}`；否则星空返回 `ShowErrMsg`「待办任务提交失败：下一步处理人为空，请手工指定！」。驳回成功后由星空工作流自行退回「开始节点」等待发起人重新提交（中转不改流程语义）。星空返回 `ShowErrMsg` 或非 JSON 错误页时统一转为可读中文错误（前端先读文本再 `try JSON.parse`，不再出现 `Unexpected token`）。
- **审批/驳回后关闭退出**：页面使用云之家桥原始接口 `qing.call('closeWebView', {})` 直接关闭当前 WebView（不再经 `closeDialog` 等待 `getJsBridgeRequestParams` 回调），失败时轮询等待桥就绪后兜底 `history.back()`/`window.close()`。
- **退回后的「重新提交」任务**：驳回退回开始节点后，星空会给发起人生成 `Consent`（`OperationKey=Submit`、中文名「重新提交」）待办，中转将其识别为退回重提任务（`resubmit=true`、`isResubmitOnly`）：不复刻审批页、不显示「重新提交」按钮，接口返回 `exitOnly:true` 与空 `buttons`，页面显示提示后自动关闭退出；`/api/approval/decision` 也拒绝经中转提交重新提交动作。
- **多接收人身份识别（或签 / 串行会签 / 并行会签）**：云之家内嵌 WebView 打开页面时，复刻页调用云之家 JS 桥 `qing.call('getPersonInfo')` 取当前登录用户信息，回传 `POST /api/approval/identity`；中转端（`src/identity.js`）仅按云之家唯一串号（openid/FEID）查本地映射文件 `data/identity-map.json` 映射到星空 `FUSERID`，命中且为待办接收人时才自动绑定身份（`source=cloudId`）。未命中时姓名只用于提示（`reason=NAME_ONLY`、`suggested` 字段），**不自动绑定、不落盘学习**，页面回退「选择本人身份」单选列表由用户手动确认。识别成功后页面顶部「当前审批人」直接显示本人姓名，无需手动选择；若识别到的人员已提交/尚未轮到串行会签，则提示状态并禁用提交按钮。桥不可用（桌面浏览器）、云之家账号未映射到星空用户（如演示假身份）或返回信息不足时会回退「选择本人身份」单选列表（每人带状态：待处理 / 等待前序会签 / 已提交·同意 / 已提交·驳回 / 已跳过，仅当前可操作身份可勾选；只剩一个可操作身份时自动选中）。提交时携带 `receiverId`，服务端校验其属于该待办接收人且在当前 `eligibleReceiverIds` 中，再以该人姓名免登代发。或签第一人提交后任务即完成并从快照移除；第二人再点同一条云之家消息仍可打开只读单据页（`processed:true`，底部按钮变为不可点击的「已审核/已驳回」，隐藏意见输入与身份选择，显示处理人与处理结果）；若第二人在旧页面再点提交则回源发现任务已完成并返回已处理提示。会签按 `assignId:receiverId` 逐人幂等，同一人重复提交被 `ALREADY_DECIDED` 拒绝。页面打开与提交前均按 `FASSIGNID` 实时回源刷新，确保串行会签轮到下一人、或签他人抢先审批时状态准确。
- **实时状态刷新与已处理只读页**：快照同步按 `SYNC_INTERVAL_MS` 周期全量覆盖；打开复刻页、查询 `/api/approval/:token` 与提交 `/api/approval/decision` 时按 `FASSIGNID` 实时回源（`fetchPendingByAssignId` → 标准 WebAPI `WF_AssignmentBill(FStatus=0)`），命中则覆盖快照项（`replaceSnapshotItem`）；回源为空说明已不在在审，移除快照项后调用 `fetchAssignByAssignId` 依次查询 `WF_AssignmentHisBill`、`WF_AssignmentBillEndHis`：查到已处理任务时渲染只读页面（`processed:true`、`buttons:[]`、`processedLabel` 由 `FPreResultName` 映射 审核通过→已审核、驳回重审→已驳回、终止流程→已终止，`processedBy` 取实际处理的接收人），不再直接报「已处理」。
- **按钮与逐人状态**：标准 WebAPI 不提供审批按钮/会签策略字段，页面渲染时以各接收人本人姓名执行 xmobile 只读 `SignLogin → GetDynamicFormConfig → CallByUrl → LoadData`（不调用 `ButtonClick`、不写数据）读取各自可见按钮树：有 `Consent/Reject` 为可操作，仅 `FFeedback/FMore` 为等待（串行会签）；任务仍在审且已有接收人处理过时判定为并行会签；集成用户只读加载仅用于已处理页面或无可用本人身份时补齐单据内容。无法读取本人按钮时页面提示云通行证未激活等原因。
- **演示/测试待办（`demo:true`）**：直接写入快照的演示项不查询、不回写星空（`XMobileWriter.submit` 对 `demo:true` 只走 dry_run 预览且不发起网络请求），`syncPending` 全量同步时保留快照中的演示项不被覆盖；在该演示待办上选择身份并通过后会直接转为只读已处理状态，用于验证或签第二人看到「已审核」。删除演示项需从 `data/approval-snapshot.json` 移除对应键（同步不会自动删除）。

## 方案 A（主链路）：星空协同云公网地址改指中转

依据星空后台「协同云集成配置」（配置存于 `T_BAS_SYSPARAMETER.FPARAMETEROBJID='BOS_XunTongConfig'`）：`FCloudServiceHost` 就是星空拼消息链接用的公网地址（实测 `http://www.tedri.cn:8899/K3Cloud/`）。星空通过 `FConnectServerURL` 向云之家推消息，勾选的「发送协同云消息」「轻应用通知消息发送至待办通知」控制发不发消息，与域名无关。

1. 现场只把 `FCloudServiceHost` 的端口由 `8899` 改为 `5993`，路径 `/K3Cloud/` 不变（即 `{PUBLIC_BASE_URL}/K3Cloud/`），**保持两个勾选项勾选**；星空继续按原模板推送协同云消息与轻应用待办通知，消息里的点击基址改为中转。
2. **同形变形设计**：完全沿用现有云之家内嵌链接格式（路径 `/K3Cloud/mobile/k3cloud.html`、参数 `entryrole=XT&appid=10681&formId=MOB_DistributionWFBill&formType=mobileform&pkId=<FASSIGNID>&acctid=...&client_id=10037&expire_time=...`），只把主机端口改为中转 HTTP/HTTPS 地址，并追加一个一次性令牌参数 `bridge_token`：

   | 项 | 现有链接 | 变形后链接 |
   |---|---|---|
   | 主机 | `125.75.127.145:8899`（或 `www.tedri.cn:8899`） | 中转 HTTP/HTTPS 地址 |
   | 路径 | `/K3Cloud/mobile/k3cloud.html` | 不变 |
   | 原有参数 | `entryrole/appid/formId/formType/pkId/acctid/client_id/expire_time` 等 | 全部保留、顺序不变 |
   | 新增参数 | — | `&bridge_token=<HMAC 一次性令牌>` |

3. 中转入口 `src/entry.js` 校验 `acctid`、`expire_time` 与本地在审快照，按 `pkId=<FASSIGNID>`（兼容 `procInstId` 兜底）定位映射，签发绑定 `assignId/receiverId/jti/exp` 的一次性令牌并 302 到上述同形变形链接，写 `k3_entry_hit` 审计。带 `bridge_token` 的同形链接直接渲染复刻页并写 `message_opened` 审计，不二次跳转；`/a/{token}` 作为测试链接入口保留。全程不回连星空公网地址。**入口未命中快照时按 `pkId` 实时回源标准 WebAPI 一次（`fetchPendingByAssignId`；若 `pkId` 是流程实例 ID 则经 `WF_MyProcInst` → 单据编号 → 在审/已办任务定位），命中即合并进快照并写 `k3_entry_refreshed` 审计**，解决刚发起单据在同步间隔内点击消息被误判「已处理」的问题。
4. 入口限制：带 `custparam=pkType@InstId;formType@msg` 的流程节点通知拒绝签发审批令牌；只接受本地快照或实时回源命中的在审待办；单接收人待办严格绑定 `receiverId`，多接收人待办令牌不绑定具体个人（与原星空链接行为一致，一次性消费 + 24h 失效），由复刻页在云之家内嵌 WebView 中调用 `qing.call('getPersonInfo')` 自动识别点击人身份（无法识别时回退页面选择本人身份），提交时服务端校验接收人/当前可操作状态。`pkId=FPROCINSTID` 兜底在同一流程实例存在多个在审任务时返回 `AMBIGUOUS_PROCINST` 拒绝定位（并行分支防误选）。

本地模拟入口点击（不连接星空）：

```bash
npm run entry-test [assignId]
```

## 方案 B（备选）：中间件主动调用云之家开放平台推送

`src/yunzhijia/` 读取本地身份映射文件 `data/identity-map.json`（运维维护/一次性导出）把 `FUSERID` 映射为 `FOPENID`；配置 `YUNZHIJIA_CONTACT_TOKEN` 后还会按姓名调用云之家通讯录只读接口补全。为每位审批人签发一次性令牌链接并调用云之家消息接口，默认 `dry_run`。仅当方案 A 不可行时启用，且需先关闭星空「发送第三方消息」避免重复，并确认 `YUNZHIJIA_MESSAGE_PATH` 后再切 `live`。

```bash
npm run push-messages -- --limit=10
npm run push-messages -- 6adb33007e5cfb --force
```

## 防误审保险

2026-12-29 已在生产抓包确认星空原生移动审批多步协议并写入 `config/xmobile-protocol.json`（`confirmed=true`）：`SignLogin`（按审批人姓名 `FNAME` 签名）→ 详情页 `GetDynamicFormConfig`/`LoadData` → `ButtonClick(Consent/Reject)` 打开 `MOB_XWFApproval` 审批弹窗 → 弹窗 `ButtonClick(Submit + FCOMMENT)`；实测以严浪身份审批 `CGSQ202612290009` 成功后正式库 `T_WF_ASSIGN.FSTATUS` 由 `0` 变 `1`。

`dry_run` 仅记录多步待发报文与审计、不向星空发任何请求；只有协议模板 `confirmed=true` 且 `APPROVAL_WRITE_MODE=live` 才允许真实提交。live 时按令牌或提交的 `receiverId` 解析审批人姓名；多接收人待办优先由云之家 `getPersonInfo` 自动识别本人身份，识别失败回退页面手动选择本人身份（`receiverId` 必须属于接收人且在当前可操作集合），服务端校验通过后才以该人姓名免登代发，防止以错误身份审批。

## 一期范围

仅「审核通过 `Consent`」与「驳回重审 `Reject`」+ 审批意见；附件支持查看/下载（白名单校验）；终止流程、传阅、转发、加签、批量审批后续扩展。

## REST 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/health` | 公开仅返回 `ok/snapshotAt/pendingCount/writeMode/sqlEnabled/lastSyncError`；携带有效 `x-internal-key` 时额外返回协议/代理/测试审批人覆盖等内部配置详情 |
| `GET` | `/K3Cloud/*` 或 `/mobile/*` | 方案 A 同形入口：无 `bridge_token` 时按 `pkId` 302 到同形变形链接；带 `bridge_token` 时直接渲染复刻页 |
| `GET` | `/a/:token` | 一次性令牌对应的复刻审批页（只渲染 JSON） |
| `GET` | `/api/approval/:token` | 审批 JSON（不含内部字段）；已使用令牌且任务未处理完成时返回 409 `TOKEN_USED` |
| `GET` | `/api/approval/:token/attachment/:attId` | 附件白名单下载（验签 + `BOS_Attachment(FID)` 归属校验；标准分块下载/原生回退） |
| `POST` | `/api/approval/identity` | `{token, person}`，按云之家 `getPersonInfo` 的 openid/FEID 映射自动匹配待办接收人；仅姓名匹配时返回 `matched:false, reason:'NAME_ONLY', suggested` 供页面提示，不自动绑定 |
| `POST` | `/api/approval/decision` | `{token, receiverId?, actionResult, disposition}`，多接收人必须带 `receiverId`；幂等与状态机校验，决策读-改-写串行化 |
| `POST` | `/api/internal/issue-token` | 内网签发一次性令牌，需 `x-internal-key` 头且仅允许内网直连（公网反代/公网域名 403 `INTERNAL_ONLY`） |
| `POST` | `/api/internal/sync` | 内网触发只读快照同步，需 `x-internal-key` 头且仅允许内网直连 |
| `POST` | `/api/internal/push-messages` | 内网触发云之家消息生成/推送（`{assignId,limit,mode,force}`），需 `x-internal-key` 头且仅允许内网直连 |

## 生产部署与运维

### 环境与目标路径

| 项 | 值 |
|---|---|
| 生产服务器 | `192.168.20.31`，SSH 端口 `22`（写入 `.env` 的 `SSH_HOST` / `SSH_PORT`） |
| 登录用户 | `yl`（凭据存于 `.env` 的 `SSH_USER` / `SSH_PASSWORD`，勿写入文档或提交） |
| 部署目录 | `/opt/K3cloud` |
| 监听地址 | `HOST=0.0.0.0`、`PORT=3200`（`3100` 被 `plm-api`、`3030` 被 `skydra-ai-agent-kingdee` 占用） |
| 对外地址 | `PUBLIC_BASE_URL=http://www.tedri.cn:5993`（公网 nginx 整站直转 `http://192.168.20.31:3200/`，路径不变，仅端口 `8899 → 5993`） |
| 进程管理 | pm2 进程名 `k3cloud-approval-bridge`，已执行 `pm2 save` |
| Node / npm | v24.24.0 / 11.21.3 |

`.env` 与 `.env.middleware` 预先放在 `/opt/K3cloud`；`src/config.js` 优先加载 `.env.middleware`，再兜底 `.env`。`.env` 中的访问边界须原样保留；`src/config.js` 在启动与建连时硬拦截边界主机。

### 上传与安装

开发机打包（不含 `node_modules`、`data`、`.env*`）：

```bash
tar --exclude=node_modules --exclude=data --exclude='.env*' --exclude='*.log' \
  -czf /tmp/k3cloud-bridge-deploy.tar.gz \
  package.json package-lock.json src public config test docs README.md .gitignore
```

用 paramiko/SFTP 上传至 `/opt/K3cloud/deploy.tar.gz`，在生产服务器执行：

```bash
cd /opt/K3cloud
tar -xzf deploy.tar.gz && rm -f deploy.tar.gz
npm ci --omit=dev
npm test
```

生产服务器 `npm` 源可达（`npm ping` 正常），无需上传约 70MB 的 `node_modules`。

### 启动、重启与停止

```bash
cd /opt/K3cloud
pm2 start src/server.js --name k3cloud-approval-bridge   # 首次启动
pm2 restart k3cloud-approval-bridge                      # 改配置或更新代码后重启
pm2 stop k3cloud-approval-bridge                         # 停止
pm2 save                                                 # 固化进程列表
pm2 status k3cloud-approval-bridge                       # 查看状态
```

`pm2 restart` 后首次 `curl` 可能出现连接被拒，服务需 1–2 秒完成启动与快照同步后再测。

### 日志与审计查询

```bash
pm2 logs k3cloud-approval-bridge --lines 30 --nostream
tail -n 50 /home/yl/.pm2/logs/k3cloud-approval-bridge-out.log
tail -n 50 /home/yl/.pm2/logs/k3cloud-approval-bridge-error.log
tail -n 20 /opt/K3cloud/data/audit.jsonl
grep '"event":"k3_entry_hit"' /opt/K3cloud/data/audit.jsonl | tail -5
grep '"event":"decision_finished"' /opt/K3cloud/data/audit.jsonl | tail -5
```

审计事件：`token_issued`、`test_link_issued`、`k3_entry_hit`、`k3_entry_rejected`、`message_opened`、`message_dry_run`、`message_pushed`、`message_push_failed`、`decision_received`、`decision_finished`、`decision_failed`。

### 生产测试命令

1. 健康检查：

```bash
curl -s http://127.0.0.1:3200/api/health
curl -s http://192.168.20.31:3200/api/health
```

正常返回包含 `ok:true`、`pendingCount`（在审待办数）、`writeMode`、`publicBaseUrlConfigured:true`、`lastSyncError:null`。

2. 入口完整链路测试（自动取快照首条待办，验证 `302` 同形变形链接与审批页渲染）：

```bash
cd /opt/K3cloud && ASSIGN_ID=$(python3 -c "import json;print(list(json.load(open('data/approval-snapshot.json'))['items'].values())[0]['assignId'])") && EXP=$(($(date +%s)+3600)) && URL="http://192.168.20.31:3200/K3Cloud/mobile/k3cloud.html?entryrole=XT&appid=10681&formId=MOB_DistributionWFBill&formType=mobileform&pkId=${ASSIGN_ID}&acctid=659390e630308e&client_id=10037&expire_time=${EXP}" && curl -s -D - -o /dev/null "$URL" | grep -iE '^HTTP/|^location:' && LOC=$(curl -s -D - -o /dev/null "$URL" | awk 'tolower($1)=="location:"{print $2}' | tr -d '\r') && curl -s -o /tmp/approval.html -w "页面 HTTP %{http_code}, 大小 %{size_download} 字节\n" "$LOC" && grep -o '审批详情' /tmp/approval.html | head -1
```

3. CLI 生成同形测试链接（不连接星空）：

```bash
cd /opt/K3cloud && npm run entry-test
```

4. 提交一条审批结论（`dry_run` 模式仅记录不实发星空；同一待办不可重复提交）：

```bash
cd /opt/K3cloud && TOKEN=$(npm run entry-test --silent | python3 -c "import sys,json;print(json.load(sys.stdin)['redirectUrl'].split('bridge_token=')[1])") && curl -s -X POST http://192.168.20.31:3200/api/approval/decision -H 'Content-Type: application/json' -d "{\"token\":\"$TOKEN\",\"actionResult\":\"Consent\",\"disposition\":\"生产HTTP测试\"}"
```

### 公网 nginx 反向代理与现场验证

公网口径：**只改端口，路径不变** —— 星空与云之家仍使用 `http://www.tedri.cn:5993/K3Cloud/`（原为 `:8899/K3Cloud/`），公网 nginx 把 `http://www.tedri.cn:5993/` 整站直转到 `http://192.168.20.31:3200/`，不剥离、不改写任何路径。后端 `/K3Cloud/...` 入口、`/style.css`、`/app.js`、`/api/...` 与公网路径一一对应。

```nginx
server {
    listen 5993;
    server_name www.tedri.cn;
    location / {
        proxy_pass http://192.168.20.31:3200/;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        add_header X-Frame-Options ALLOWALL always;
    }
}
```

- `.env.middleware` 中 `PUBLIC_BASE_URL=http://www.tedri.cn:5993`；修改后需 `pm2 restart k3cloud-approval-bridge --update-env`。
- 星空「协同云集成配置」的 `FCloudServiceHost` 设为 `http://www.tedri.cn:5993/K3Cloud/`，云之家「链接新域名」也填同一地址，并保持两项消息勾选。
- 服务端按 `PUBLIC_BASE_URL` 的 pathname 注入复刻页资源前缀（根地址时为空），审批提交走 `/api/approval/decision`。

公网端到端验证命令（开发机执行）：

```bash
curl -sS -i http://www.tedri.cn:5993/api/health
curl -sS -i 'http://www.tedri.cn:5993/K3Cloud/mobile/k3cloud.html?entryrole=XT&appid=10681&formId=MOB_DistributionWFBill&formType=mobileform&pkId=<FASSIGNID>&acctid=659390e630308e&client_id=10037&expire_time=<未来秒级时间戳>'
# 上一条返回 302，Location 为附加 &bridge_token= 的同形链接；继续请求该 Location 应返回 200 审批页
curl -sS -o /dev/null -w '%{http_code}\n' http://www.tedri.cn:5993/style.css
curl -sS -o /dev/null -w '%{http_code}\n' http://www.tedri.cn:5993/app.js
```

> **云之家内嵌必查项**：公网 nginx 若全局下发 `X-Frame-Options: SAMEORIGIN`（内网直连 3200 无此头），会阻止云之家跨域 iframe 嵌入审批页。需在 `location /` 中覆盖为 `add_header X-Frame-Options ALLOWALL always;`（或移除该头，仅由后端 CSP `frame-ancestors *` 控制），并在云之家 App 真机点开验证。

### 云之家数据中心校验白名单代理

云之家「配置数据中心 / 链接新域名」会访问 `http://www.tedri.cn:5993/K3cloud` 并校验管理员账号，实际请求以下星空 ServiceFacade / WebApi 接口。中转通过 `src/validation-proxy.js` 仅把**精确匹配的白名单路径**转发到内网星空 IIS，其余接口一律不代理，公网不映射 IIS 端口：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.Account.AccountService.GetDataCenterList.common.kdsvc` | 获取数据中心列表 |
| POST | `/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.DataCenterService.GetProductVersion.common.kdsvc` | 产品版本 |
| POST | `/K3cloud/Kingdee.BOS.ServiceFacade.ServicesStub.DataCenterService.GetProductEdition.common.kdsvc` | 产品版本类型 |
| POST | `/K3cloud/Kingdee.BOS.WebApi.ServicesStub.AuthService.ValidateUser.common.kdsvc` | 管理员账号密码校验 |
| POST | `/K3cloud/Kingdee.K3.Mobile.WebApi.ServicesStub.Services.LightAppMsgService.InitLightAppConfig.common.kdsvc` | 轻应用配置初始化 |

配置：`K3_INTERNAL_SERVER_URL=http://198.168.6.14/k3cloud`（用户已明确授权仅用于上述白名单只读校验代理；`K3_VALIDATION_PROXY_PATHS` 可追加路径，`K3_VALIDATION_PROXY_TIMEOUT_MS` 默认 10000）。`198.168.6.14` 属 `.env` 原边界主机，仅此一项放行，`DB_SERVER` / `K3_SERVER_URL` 仍受 `src/config.js` 硬拦截；代理会过滤上游 `X-Frame-Options: DENY` 与 hop-by-hop 头，审计事件为 `validation_proxy` / `validation_proxy_failed`。安全加固（2026-12-30）：仅允许 `GET/POST/HEAD`（其他 405）、请求体上限默认 64KB（超限 413 `BODY_TOO_LARGE`）、单 IP 每分钟默认 60 次（超限 429 `RATE_LIMITED`），对应 `VALIDATION_PROXY_MAX_BODY_BYTES` / `VALIDATION_PROXY_RATE_LIMIT`。

现场结论（2026-12-28）：云之家「链接新域名」+ 管理员验证全部通过，5 条路径审计均为 `status:200`，无新的 `unmatched_request`。

### 排障速查

| 现象 | 原因与处理 |
|---|---|
| 端口不通或 `EADDRINUSE` | `ss -ltnp` 检查 `3200`；被占用则改 `.env.middleware` 的 `PORT`，仅本机可访问则检查 `HOST=0.0.0.0`，改后 `pm2 restart` |
| 启动报「属 .env 第71-72行访问边界主机」 | `K3_SERVER_URL` 命中边界主机，未授权禁止访问；仅放行已授权的 `http://198.168.6.14/k3cloud`（SQL 已停用，不再使用 `DB_SERVER`） |
| `pm2 restart` 后 curl 立即失败 | 启动与快照同步尚未完成，稍后重试并看 `pm2 logs` |
| 云之家点击报 `ERR_CONNECTION_ABORTED` | `PUBLIC_BASE_URL` 须为云之家可访问地址，且星空 `FCloudServiceHost` 已指向该地址 |
| 审批后星空待办未消除 | 当前 `APPROVAL_WRITE_MODE=dry_run`，只在 `data/audit.jsonl` 记录待发报文；需抓包确认协议并切 `live` |
| 入口提示「流程节点通知，无需审批」 | 链接带 `custparam=pkType@InstId;formType@msg`，属节点消息而非可审批待办，须使用 `Todo=1` 待办消息链接 |
| 入口提示「该待办已处理或不在当前在审快照中」 | 先看 `data/audit.jsonl` 是否只有 `k3_entry_rejected` 无 `k3_entry_refreshed`：刚发起的单若实时回源标准 WebAPI 仍未查到，说明流程/待办事务尚未落库，稍后重试；若为旧单，检查 `SYNC_LIMIT` 是否小于正式库在审待办总数（2026-12-29 实测 3290 条，已设 10000）；若 `WF_AssignmentBill` 查询报错，检查 `K3_SERVER_URL`/集成用户凭据与 `pm2 logs` 中 WebAPI 登录错误 |
| 云之家校验报 404 | 查 `grep unmatched_request /opt/K3cloud/data/audit.jsonl \| tail`，把新路径加入 `src/validation-proxy.js` 的 `DEFAULT_PROXY_PATHS` 并重启；勿开放通配代理 |
| 驳回报「下一步处理人为空，请手工指定！」 | 复刻页/代发需先在弹窗选中「下一步处理人」列表首行（`InvokeControlMethod SelectRows`），且 `Submit` 的 `pparams` 首项带 `FHANDLERENTITY` 选择对象（2026-12-30 已修复，见协议配置 `approval.rejectHandler*`）；若星空某流程无该列表（如 `FISREJECTSTARTNODE=1` 直接退回发起人），代码仅在弹窗返回含 `FHANDLERENTITY` 时才选中并随报文提交 |
| 页面报 `Unexpected token ... is not valid JSON` | 服务端或上游返回了 HTML/纯文本错误页；`src/writer/xmobile.js` 已对非 JSON 响应与 `ShowErrMsg` 统一提炼可读错误，`public/app.js` 改为先读文本再解析 JSON |
| 驳回后出现「重新提交」页面 | 驳回退回开始节点是星空工作流原生行为（发起人会收到「重新提交」待办）；中转已将该类任务识别为 `resubmit`，返回 `exitOnly:true` 并自动关闭页面，不再渲染「重新提交」按钮；若仍出现请确认生产已更新 `src/mapper.js`/`src/server.js`/`public/app.js` 并重启，稍等一轮快照同步 |
| 驳回后云之家仍提示「您提交的流程已被驳回,请及时处理」 | 该消息由星空工作流引擎经协同云推送（`T_BAS_YUNZHIJIALOG.FMSGSOURCE=业务审批`），文案取自流程定义 `StartActivity.OriginatorModifyAction` 的 `MessageTitle/MessageContent`，不经过中转、中转无法拦截；需在星空【流程设计中心】修改该审批流开始节点「重新提交」动作的标题/内容或关闭云之家通知，保存并发布（非二开，纯配置） |
| 多接收人身份未能自动识别，页面仍显示「选择本人身份」 | 自动识别依赖云之家客户端内嵌 WebView 的 `qing.call('getPersonInfo')` 与本地 `data/identity-map.json`（openid→FUSERID，仅运维维护）；桌面浏览器、演示单（`demo:true`）或云之家账号未映射时会回退手动选择，审核仍可正常提交。姓名匹配仅用于提示（`reason=NAME_ONLY`、`suggested`），不会自动绑定或写入映射文件；可查审计 `grep identity_resolved /opt/K3cloud/data/audit.jsonl \| tail` 看 `matched/reason/source` |
| 公网访问 `/api/internal/*` 返回 403 `INTERNAL_ONLY` | 预期行为：内部管理接口仅允许内网直连（带 `X-Real-IP`/`X-Forwarded-*` 反代头或 `Host` 为公网域名一律拒绝）；运维请在 20.31 内网地址 `http://192.168.20.31:3200/api/internal/...` 调用并带 `x-internal-key` |
| 多接收人待办提示「请先选择本人身份」或「当前没有可操作的审批身份」 | 自动识别成功时不会再提示选择；若仍提示说明身份识别失败回退手动选择，需在页面顶部单选本人姓名后提交；若无可选身份，说明待办可能已由他人处理或串行会签尚未轮到当前人（页面打开时会实时回源刷新状态），返回云之家待办列表重新进入即可 |
| 自动识别成功但提示「当前身份 XXX 的状态为…暂不可提交审批」 | 该接收人已提交或串行会签尚未轮到（状态 `done`/`waiting`/`skipped`），页面按当前身份展示状态并禁用按钮，返回云之家等待待办状态更新后再进入 |
| 或签第二人点击消息 / 在旧页面提交 | 或签任一接收人处理即完成任务；第二人点击同一条消息时中转回源查询已处理任务（`fetchAssignByAssignId`），仍可打开单据只读页，底部按钮变为不可点击的「已审核/已驳回」并显示处理人；若第二人在已打开但未刷新的旧页面点击提交，提交前强制回源发现任务已不在在审（`ASSIGN_NOT_FOUND`），返回「该待办已处理或已完成」属预期 |
| 会签同一人重复提交提示「该审批人已提交过审批结论」 | 会签按 `assignId:receiverId` 逐人幂等，同一接收人只能提交一次；下一位接收人从云之家消息重新进入并选择本人身份后提交 |

## 现场启用步骤（零星空二开）

1. 在星空后台确认「第三方系统登录授权」应用 ID/密钥，并填入 `.env.middleware` 的 `K3_*`（`K3_SERVER_URL=http://198.168.6.14/k3cloud`、`K3_USERNAME` 仅兜底）。
2. 原生协议已完成抓包确认（2026-12-29，`config/xmobile-protocol.json`，`confirmed=true`），设置 `XMOBILE_PROTOCOL_FILE=./config/xmobile-protocol.json`。
3. 先保持 `APPROVAL_WRITE_MODE=dry_run` 核对审计中的多步待发报文（`data/audit.jsonl`），确认无误后再切 `live`。
5. 现场把星空「协同云集成配置」的 `FCloudServiceHost` 改为 `http://www.tedri.cn:5993/K3Cloud/`（只改端口 `8899 → 5993`，路径不变），云之家「链接新域名」也填该地址，并**保持「发送协同云消息」「轻应用通知消息发送至待办通知」勾选**；公网 nginx 整站直转 `http://192.168.20.31:3200/` 且覆盖 `X-Frame-Options` 后，先生效一张测试待办，确认实际到达的 URL 与参数，最后撤销星空 8899 公网映射（IIS 端口与内网地址均不变）。
6. 方案 B 仅在方案 A 不可行时启用：关闭星空「发送第三方消息」，确认 `YUNZHIJIA_MESSAGE_PATH` 后再以 `npm run push-messages -- --live` 推送。
