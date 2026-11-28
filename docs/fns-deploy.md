# 部署自建中心库（fast-note-sync-service）

`omem sync` 只对接一个自建的 [fast-note-sync-service](https://github.com/haierkeys/fast-note-sync-service)（下称 fns）。本文写给部署它的人：怎么起服务、怎么加固、怎么给 omem 建 vault 和 token。协议细节见 [fns-protocol.md](fns-protocol.md)，客户端用法见 [Skill 的 sync 参考](../skills/obsidian-memory/references/sync.md)。

以下内容在 fns v3.6.1 上核对过。

## 1. 资源

单用户、几千篇笔记：1 核、512 MB–1 GB 内存、10–20 GB 磁盘足够（估算，fns 官方没给要求）。Docker 镜像约 125 MB。可以和其他服务共用一台 VPS 或 NAS。

## 2. 起服务

```bash
mkdir -p /srv/fns/storage /srv/fns/config
docker run -d --name fast-note-sync-service --restart unless-stopped \
  -p 127.0.0.1:9000:9000 \
  -v /srv/fns/storage:/fast-note-sync/storage \
  -v /srv/fns/config:/fast-note-sync/config \
  haierkeys/fast-note-sync-service:latest
```

- 端口只绑定在 `127.0.0.1`，对外由下一节的 nginx 提供 HTTPS。
- 第一次启动会生成 `/srv/fns/config/config.yaml`。数据（SQLite 数据库、附件）在 `/srv/fns/storage`。
- 生产环境建议把 `latest` 换成固定版本号，升级前先在测试实例上跑一遍 `omem sync`。

## 3. HTTPS（必须）

`omem remote add` 对非本机地址只接受 `https://`。用 nginx 反向代理，WebSocket 路径 `/api/user/sync` 要单独升级连接。改编自 fns 仓库的 `scripts/https-nginx-example.conf`：

```nginx
server {
    listen 443 ssl;
    server_name memory.example.com;
    ssl_certificate     /etc/letsencrypt/live/memory.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/memory.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 300m;   # omem 同步最大 256 MB 的附件；太小会让大附件上传报 413
    proxy_buffering off;

    location / {
        proxy_pass http://127.0.0.1:9000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
    location /api/user/sync {
        proxy_pass http://127.0.0.1:9000/api/user/sync;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

nginx 不在同一台机器上时，把它的 IP 加进 `config.yaml` 的 `server.trusted-proxies`，否则 fns 会忽略转发头。家里的 NAS 没有公网 IP 时，可以用内网穿透（如 Cloudflare Tunnel），同样必须是 HTTPS。

## 4. 加固 `config.yaml`

改完重启容器（`docker restart fast-note-sync-service`）。

| 配置项 | 建议值 | 原因 |
|---|---|---|
| `user.register-is-enable` | 先注册好自己的账号，再改成 `false` | 关掉公开注册，别人无法在你的服务器上开账号 |
| `server.ext-api-url` | `https://memory.example.com` | WebGUI 用它定位 API 地址 |
| `app.history-keep-versions` | 默认 `100` | 每篇笔记保留的历史版本数，决定磁盘增长上限 |
| `app.soft-delete-retention-time` | 默认 `"90d"` | 回收站保留时长；`omem sync` 的删除只进回收站，这段时间内都能恢复 |

## 5. 为 omem 建 vault 和 token

在 WebGUI（`https://memory.example.com`）里：

1. **新建 vault**，例如 `memory`。fns 不会在写入时自动建 vault，没有它 `omem remote login` 会报"vault 不存在"。
2. **新建 API token**，权限设为：
   - 协议（protocol）：`rest,ws`。少了 `ws` 就无法写笔记，因为带冲突检查的写入只走 WebSocket。
   - 功能（function）：`note_rw,file_rw`
   - 限制 vault：只勾 `memory`。token 泄露时，影响范围就只有这一个 vault。
   - 有效期按需设置，到期后在每台机器上重新 `omem remote login`。
3. **不要**把 fns 的 Obsidian 插件或 FastNodeSync-CLI 指向这个 vault。它们按文本合并，会破坏 `log.md`、`projects.yaml` 等语义文件。这个 vault 只给 `omem sync` 用。你自己的笔记 vault 请另建一个。

然后在每台机器上：

```bash
omem remote add hub https://memory.example.com --vault memory
```
```bash
omem remote login hub
```
```bash
omem sync
```

`omem remote login` 会先检查连接、vault 和 WebSocket 登录，全部通过才保存 token。token 存进系统的凭据存储：macOS 钥匙串、Linux 桌面钥匙环（需要 `secret-tool`，Debian/Ubuntu 上的包名是 `libsecret-tools`）、Windows DPAPI。没有桌面钥匙环的 Linux 服务器会退回 0600 权限的文件。

## 6. 秒级同步（可选）

默认情况下，各宿主在后台最多每 10 分钟同步一次。想要另一台电脑写入后几秒内同步过来，在每台电脑上运行：

```bash
omem sync watch --install
```

它会注册为开机自启的用户服务（macOS launchd、Linux `systemd --user`、Windows 任务计划），日志在 `~/.laya/logs/omem-sync-watch.log`，用 `omem sync watch --uninstall` 移除。它依赖 WebSocket 推送，所以 nginx 必须按第 3 节转发 `/api/user/sync`。

## 7. 备份与恢复

- **整机备份**：备份 `/srv/fns/storage` 和 `/srv/fns/config` 两个目录即可，SQLite 数据库和附件都在里面。备份时最好先停容器，或者用 SQLite 的在线备份。
- **单篇恢复**：误删或改坏的笔记，可以在 WebGUI 里从回收站或历史版本恢复，下一次 `omem sync` 会把恢复的版本同步到各台机器。
- **本机恢复**：某次同步写坏了本地 Vault 时，用 `omem sync rollback` 回到同步前的快照。
- 每台机器本身就有完整的 Vault 副本。服务器数据全部丢失、或换成了新建的 vault 时，普通的 `omem sync` 会发现"大部分文件在服务器上不见了"，**不会删除本地文件**，只给出提示。这时先在 WebGUI 里建好空 vault，再在内容最全的那台机器上运行 `omem sync --reseed --yes`，把本机 Vault 重新上传；其他机器照常 `omem sync`，内容不同的笔记会作为冲突副本保留下来。

## 8. 检查

```bash
omem remote status
```
```bash
omem doctor
```

`remote status` 显示服务器版本、REST 和 WebSocket 是否正常，以及本 Vault 上次同步的时间和结果。`doctor` 显示后台同步是否开启，以及等待合并的笔记数量。
