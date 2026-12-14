# vless-ws

一个**零依赖**的 VLESS over WebSocket 服务端，单文件 `server.js`，专为免费 PaaS（Render / Railway / Koyeb）设计。

不需要 npm 依赖、不需要编译、不需要域名，部署完拿到 `https://xxx.onrender.com` 就能用。

## 部署（Render 免费层）

1. Fork 或直接把这个仓库接到 Render
2. **New → Web Service** → 选这个仓库
3. Runtime `Node`，Build Command `npm install`，Start Command `node server.js`
4. Instance Type 选 **Free**
5. 环境变量：

| Key | Value |
|---|---|
| `UUID` | 你自己生成的 UUID（36 位，如 `8f3a1c92-5d4e-4b71-9a06-2c7be5d1f8a3`） |
| `WS_PATH` | `/ws` |
| `NODE_VERSION` | `20` |

6. 部署完得到域名 `https://<name>.onrender.com`

## 客户端参数

| 项 | 值 |
|---|---|
| 协议 | VLESS |
| 地址 / 端口 | `<name>.onrender.com` / `443` |
| 传输 | WebSocket，路径 `/ws`，Host 头 = 域名 |
| TLS | 开启，SNI = 域名 |
| UUID | 环境变量里那个 |
| UDP / mux | **关闭**（服务端只转发 TCP） |

分享链接形式：

```
vless://<UUID>@<name>.onrender.com:443?encryption=none&security=tls&sni=<name>.onrender.com&fp=chrome&type=ws&host=<name>.onrender.com&path=%2Fws#RENDER
```

## 环境变量一览

| 变量 | 必填 | 说明 |
|---|---|---|
| `UUID` | 是 | 客户端凭据 |
| `WS_PATH` | 否 | WebSocket 路径，默认 `/ws`，想更隐蔽就改成随机串 |
| `PORT` | 否 | PaaS 自动注入；本地默认 8080 |
| `TLS_CERT` / `TLS_KEY` | 否 | 自己在 VPS 上跑 HTTPS 直连时用（PEM 路径） |
| `TLS_PFX` / `TLS_PFX_PASS` | 否 | 同上，PFX 形式 |

## 能力与限制

- ✅ TCP 转发（CMD=1），目标支持域名 / IPv4 / IPv6
- ✅ 25 秒一次 WS ping，防 PaaS / CDN 空闲超时
- ❌ 不支持 UDP（CMD=2）和 mux（CMD=3）—— 客户端里关掉即可
- ⚠️ 免费实例会休眠：Render 15 分钟无访问就睡，下次访问冷启动 30–60 秒

## 本地跑一下

```bash
UUID=8f3a1c92-5d4e-4b71-9a06-2c7be5d1f8a3 node server.js
curl http://127.0.0.1:8080/    # 应该返回 ok
```

## 安全提示

这层只做转发，**加密靠外层 TLS**。所以务必跑在 HTTPS 之后（Render 自带），不要把明文 HTTP 暴露在公网。
UUID 等于密码，泄露了换一个重启即可。
