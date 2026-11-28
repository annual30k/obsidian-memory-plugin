# fast-note-sync-service 协议实测（P0）

- **目的**：为 `omem sync` 对接 [fast-note-sync-service](https://github.com/haierkeys/fast-note-sync-service)（下称 fns）确认协议细节。fns 的公开文档有几处互相矛盾或没有写到，这里以源码和实测为准。
- **测试对象**：fns v3.6.1（git `7a6c7879`，2026-08-14 构建），官方 Docker 镜像 `haierkeys/fast-note-sync-service:latest`，SQLite，默认配置。源码对照同一 commit。
- **测试日期**：2026-11-29。
- **结论一句话**：读取和附件用 REST；写笔记必须用 WebSocket 的 `NoteModify` 并声明 `manualMerge`，因为只有这条路径会按 `baseHash` 拒绝过期写入。REST 写入是后写覆盖先写。

## 1. 逐项结论

| # | 问题 | 结论 | 依据 |
|---|---|---|---|
| 1 | REST 列表是否返回 contentHash 和 mtime | **不返回 contentHash**。列表项有 `path`、`pathHash`、`version`、`ctime`、`mtime`、`size`、`lastTime`。变化检测靠 `version` / `lastTime`，再用 `GET /api/note` 取内容和 contentHash。附件列表 `GET /api/files` 带 `contentHash` | 实测 |
| 2 | 分页 | 参数 `page`、`pageSize`；上限 100（`app.max-page-size`），超过按 100 返回；响应 `data.pager = {page, pageSize, totalRows}` | 实测 + `config.yaml` |
| 3 | 时间戳单位 | **一律毫秒**：`ctime`、`mtime`、`lastTime`、WS 的 `lastTime` 都是 Unix 毫秒。`ws_api.md` 里"除 lastTime 外为秒"的说法不成立 | 实测；`handler_note.go` 用 `UnixMilli()` |
| 4 | REST 写入是否检查 `baseHash` | **不检查**。`POST /api/note` 带错误的 `baseHash` 照样覆盖成功，`version` 加 1 | 实测；`handler_note.go` 不读 `BaseHash` |
| 5 | WS 写入的冲突检查 | `ClientInfo.offlineSyncStrategy = "manualMerge"` 时，`NoteModify` 的 `baseHash` 与服务器当前哈希不符（或为空、或 `baseHashMissing`），返回 **code 530**（action `NoteSyncNeedPush`），附带 `serverContent`、`baseContent`、`serverHash`，**服务器内容不变，也不生成冲突副本**（提示文字说"已创建冲突副本"，实际没有）。`baseHash` 正确则返回 `NoteModifyAck`。新文件 `baseHash` 为空也能创建 | 实测；`ws_note.go:140` |
| 6 | 其他合并策略 | `newTimeMerge` 等策略会在服务器上做文本 diff 合并，**omem 不能用**：语义文件会被按文本合并 | `ws_note.go:166-300` |
| 7 | `createOnly` | 已存在时返回 code 431 `Note already exists` | 实测 |
| 8 | 重命名 | `POST /api/note/rename`，JSON `{vault, oldPath, path}`；历史版本随之迁移（v3.6.1 修复）。返回体里 `size` 为 0，是显示问题 | 实测 |
| 9 | 删除 | `DELETE /api/note?vault&path` 进回收站；`GET /api/notes?isRecycle=true` 可见；默认保留 90 天（`app.soft-delete-retention-time`） | 实测 + 配置 |
| 10 | 附件上传 | **REST 可以上传**：`POST /api/file`，multipart 字段 `vault`、`path`、`file`（可选 `ctime`、`mtime`）。`GET /api/file?vault&path` 返回原始字节，实测字节一致。REST 上传同样没有 `baseHash` 检查 | 实测；文档里只写了 GET/DELETE |
| 11 | 历史版本 | 异步写入，约 `history-save-delay`（10 秒）后出现；每篇最多保留 100 个版本（`history-keep-versions`）。磁盘增长有上限 | 实测 + 配置 |
| 12 | 路径 | 中文和空格、以 `.` 开头的目录、非 md 文本（`.yaml`、`.jsonl` 如 `00-System/reconciliation.jsonl`、`.txt`）都能作为笔记存。**路径区分大小写**：`Wiki/A.md` 与 `wiki/a.md` 是两篇 | 实测 |
| 13 | vault 不存在 | REST **不会自动创建**，返回 code 420 `Note Vault does not exist`。vault 只能在 WebGUI 里建（`POST /api/vault` 仅限 WebGUI 客户端） | 实测 |
| 14 | 响应格式 | HTTP 状态码几乎总是 200，成败看 body 的 `code`：1 成功，2 创建成功，0 失败（看 `details`），420 vault 不存在，431 已存在，315 权限受限，530 同步冲突 | 实测 |

## 2. 认证

- **Token 来源**：WebGUI 里创建的"手动 token"（对应 `POST /api/token`，只有 WebGUI 能调）。可设置：
  - `protocol`：`rest`、`ws`、`mcp`，逗号分隔。omem 需要 `rest,ws`。
  - `function`：`note_rw`、`file_rw`、`config_rw` 等。omem 需要 `note_rw,file_rw`。
  - `vaults`：**可以限制到单个 vault**。实测用限制为 `memory` 的 token 写别的 vault，返回 code 315 `Vault access restricted`。
  - `boundIp`、`userAgent`：可选绑定。
  - `expiredDays`：有效期。
- **REST 请求头**：`Authorization: Bearer <token>`；也接受 `Token: <token>` 或 `?token=`。手动 token 不要求 `X-Client`。
- **WS 握手**：连接 `GET /api/user/sync` 后，第一帧发 `Authorization|<token>`，**token 不加引号**（文档写的 `"token"` 带引号会返回 308）。第二帧发 `ClientInfo|{...}`。
- 登录（`POST /api/user/login`）发的 token 绑定 WebGUI 客户端类型，不适合给 omem 用。

## 3. 哈希

`contentHash` 和 `pathHash` 都是 32 位有符号整数，以十进制字符串表示。算法与 Java 的 `String.hashCode` 相同，按 UTF-16 码元逐个计算：

```js
const hash32 = (s) => { let h = 0; for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0; return String(h); };
```

实测与服务器一致（`"v1\n"` 得到 `114927`）。附件哈希按字节计算，文件超过阈值时只算前 5 MB 和后 5 MB（`pkg/util/hash.go`）。

32 位哈希碰撞概率不可忽略，**不能作为三方合并的共同祖先**。omem 继续在本机同步记录里保存 sha256，fns 的哈希只用来填 `baseHash` 和快速判断"有没有变"。

## 4. WebSocket 帧

- 文本帧格式为 `Action|payload`。服务端回复带 `code`、`message`、`data`、`vault`，以及原样回传的 `context`，可以用 `context` 把请求和回复对上。
- `NoteModify` 字段：`vault`、`path`、`pathHash`、`content`、`contentHash`、`baseHash`、`mtime`、`ctime`、`context`（另有 `createOnly`、`isConflictResolved`、`baseHashMissing`）。
- `NoteSync`（`{vault, lastTime, notes, delNotes, missingNotes, context}`）增量拉取：实测在一次 REST 修改之后，用上次的 `lastTime` 同步，服务器先推 `NoteSyncModify`（带完整内容和 contentHash），再推 `NoteSyncEnd`（带新的 `lastTime` 和各类计数）。
- `lastTime = 0` 的全量 `NoteSync`：只收到了带计数的 `NoteSyncEnd`（`needModifyCount: 8`），没有收到明细，明细可能需要 `NoteSyncPageAck` 分页确认。**未验证**，放到 P2 研究；P1 的全量拉取改用 REST 分页。

### 推送与分页（2026-11-29 补测）

- **推送**：一个客户端写入后，fns 会把 `NoteSyncModify` 等消息推给同一用户的所有其他 WebSocket 连接，连接上就能收到，不需要先发 `NoteSync` 注册。推送里只有 `path`、`content`、`contentHash`、`ctime`、`mtime`、`lastTime`，**没有写入者的 `clientName`**。`omem sync watch` 正是靠这一推送做到秒级同步。
- **分页顺序**：`GET /api/notes` 默认按 `mtime desc` 排序。读列表期间如果有笔记被修改，后面的条目会整体错位，可能漏掉一篇，而漏掉的那篇看起来就像"已被删除"。omem 改为 `sortBy=path&sortOrder=asc`，第 2 页起并行抓取，抓完核对总数；在因"服务器上没有了"而删除本地文件之前，还会逐个再向服务器确认。实测 3000 篇的列表耗时从 1.4 秒降到 0.7 秒。
- **写入者**：笔记列表的 `clientType` / `clientName` 记录最后一次写入它的客户端。omem 写入时记为 `omem` / `omem@<设备名>`，据此可以发现其他程序写入了中心库。
- **反向代理**：nginx 默认的请求体上限会让大附件上传返回 HTTP 413，`client_max_body_size` 至少要 300m（见 [fns-deploy.md](fns-deploy.md)）。

## 5. 对设计的影响

1. **写笔记走 WS**：`ClientInfo` 声明 `manualMerge`，每次 `NoteModify` 带上次同步时记录的远端哈希作为 `baseHash`。收到 530 就进入"重新拉取、合并、推送"的流程。Node ≥22 自带 `WebSocket`，不需要新依赖。
2. **读取走 REST**：`GET /api/notes` 分页列出全部笔记，和同步记录里保存的 `version` / `lastTime` 比较，有变化的再 `GET /api/note` 取内容。3000 篇笔记约 30 次列表请求。增量的 WS `NoteSync` 作为 P2 的优化。
3. **附件走 REST multipart**：没有并发保护。附件路径按候选 ID 区分，基本只增不改，后写覆盖的风险可以接受。推送前仍先读一次远端 `contentHash` 做检查。
4. **vault 由用户在 WebGUI 创建**：`omem remote add` 检测到 420 时，提示用户先去 WebGUI 创建 vault。
5. **token 建议**：`protocol: rest,ws`，`function: note_rw,file_rw`，`vaults: memory`。`omem remote login` 校验这三项。
6. **大小写**：macOS 和 Windows 的文件系统默认不区分大小写。拉取时如果出现只有大小写不同的两个远端路径，要报告冲突，不能写入本地。
7. **与需求文档的差异**：需求文档原先假设"REST 写入带 `baseHash` 能拿到 441"，实际不成立，冲突码是 530，并且只在 WS 的 `manualMerge` 下生效。附件也不需要等 P2 的 WS 分片，P1 就可以用 REST 同步。

## 6. 复现

```bash
docker run -d --name fns-p0 -p 127.0.0.1:19000:9000 haierkeys/fast-note-sync-service:latest
```

然后在 WebGUI（`http://127.0.0.1:19000`）注册账号、创建 vault `memory`、创建手动 token（`rest,ws`，`note_rw,file_rw`，限制为 `memory`）。按第 1 节逐项调用即可复现。P1 会把这些检查做成默认跳过的集成测试。
