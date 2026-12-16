# 部署说明（真实版后端：能搜歌）

2026-12-16 实测结论：后端代码已修复一个传参 bug（各源 `_search` 不接受
`progress_id`，旧代码多传导致所有源恒为 0 条）。修复后在云端网络搜「晴天」：
默认开启 QQ / 酷我 / 波点 / 网易云 / 千千 / JOOX / 5sing / 街声 / Jamendo；
咪咕、酷狗、汽水上游搜索返回空，可手动开启。
两阶段搜索：元数据列表秒出（每源最多 100 条、无早停截断），点击播放/下载时懒解析直链；
热门分类启动预热、全量缓存 30 分钟。本地实测搜「晴天」全量 500+ 条、搜「周杰伦」440+ 条。

手机要正式「安装到主屏幕」并打包 APK，需要后端跑在可达地址上，最好带 HTTPS。
下面三条路任选一条。

## 路线 A：家里电脑 / 局域网（最快、零账号）

需要：一台能常开（用时开即可）的电脑 + Docker（或 Python 3.10+），手机同 Wi-Fi。

解压部署包后（包里同时有 `musicdl-mobile/` 和 `musicdl/` 两个目录）：

```bash
cd musicdl-mobile
docker compose up -d --build
# 健康检查
curl http://127.0.0.1:8765/api/health
```

- 手机连同一 Wi-Fi，打开 `http://<电脑局域网IP>:8765`，搜「晴天」验证
- 局域网 HTTP 能搜歌播放，但多数安卓浏览器不能正式安装 PWA；
  要安装体验可用 `adb reverse tcp:8765 tcp:8765` 后打开 `http://127.0.0.1:8765`
- 没有 Docker 时按 README 本地运行步骤用 Python 启动，效果一样
- 停：`docker compose down`；看日志：`docker compose logs -f`

## 路线 B：Altare（免费、给 HTTPS 地址、不用常开电脑）

需要：Altare 账号（注册/登录由本人完成）+ 一个 GitHub 仓库（私有即可，
部署包解压后把 `musicdl-mobile/` 与 `musicdl/` 一起推上去，仓库根目录
同时含这两个目录）。领 Bolts 需绑定 Discord，部署本身按平台页面提示走。

Altare 有两种相关产品，别选错：

1. **App Hosting（推荐）**：从 GitHub 部署 Python/Flask 应用，每个应用给
   `https://<应用名>.go.altare.global` HTTPS 地址，全天候在线不休眠。
   在控制台 Apps → New app → GitHub repository，连接 GitHub 并选仓库后，
   把命令改成：
   - Install command：
     `pip install --no-cache-dir -r musicdl-mobile/requirements.txt`（精简依赖，只装这一个文件；不要再装 musicdl/requirements.txt，含 av/nodejs-wheel 等大包会撑爆云端磁盘）
   - Start command：`python musicdl-mobile/app.py`
   - 环境变量：`HOST=0.0.0.0`、`MUSICDL_ACCESS_PASSWORD=<你自己的密码>`
     （`PORT` 由平台注入，后端会自动读；`MUSICDL_REPO` 不用设，
     默认按同级 `../musicdl` 解析）
   - Health check path：`/api/health`
   - Python 版本选 3.12（平台支持 3.11–3.14）
2. **Docker Apps**：跑现成镜像并给 HTTPS 地址，但镜像要先推到
   Docker Hub / GHCR 等仓库（需注册表账号），比路线 1 多一步。
   本项目 `Dockerfile` 构建上下文是同时含两个目录的根目录，容器端口 8765
   （平台注入 `PORT` 时自动适配）。

注意：Altare 旧式「Server 模板」（Python 模板 + 分配端口）只给
`http://<地址>:<端口>`，HTTPS/自定义域名不内置，不适合装 PWA，别走那条。
Always Free 资源池约 4 GB 内存 / 125% CPU / 15 GB 磁盘，跑本后端足够；
下载文件落在后端磁盘，注意配额、别囤大文件（QQ 无损一首可达上百 MB）。

部署后打开 `https://<应用名>.go.altare.global/api/health` 返回
`{"ok": true, ...}`，再在手机上打开同地址、输访问密码、搜「晴天」，
能出结果能播放即全链路通；这个 HTTPS 地址之后打包 APK 也要用。

## 路线 C：其他免费 / 低成本云

- **Oracle Cloud Always Free**：ARM 虚拟机 2 OCPU / 12 GB（2026 年已减半，
  以官网为准），自己装 Docker 后按路线 A 命令跑，再用 Caddy/Nginx +
  免费域名或 DuckDNS 之类做 HTTPS。需要注册账号并绑卡验证，热门区域
  经常没容量，长期闲置可能被回收。适合愿意折腾的人。
- **Render 免费 Web Service**：512 MB 内存、15 分钟无访问休眠、冷启动约
  1 分钟；能跑但搜歌时刚唤醒会慢。需要 GitHub 账号，部署方式同 Altare
  路线 1（Docker 或 Python 命令）。
- **Railway / Fly.io**：免费额度很小或需绑卡，长期常开约几美元/月；
  部署方式同上。只是自用搜歌的话，Altare 免费版更划算。
- **家里电脑 + 内网穿透**：电脑按路线 A 跑，再用带 HTTPS 的穿透工具
  （如 Altare Tunnels：`altr tunnel 8765`，免费版 2 条隧道）映射出去。
  效果同云部署，但电脑要常开。

## 安全提醒（重要）

后端内置可选访问密码：设置环境变量 `MUSICDL_ACCESS_PASSWORD=你自己的密码` 后，
手机打开页面会先弹出密码框，输对才放行搜索/播放/下载（cookie 长期记住（10 年，浏览器实际上限约 400 天））。

- 局域网自用可以不设；一旦映射到公网，务必设置这个密码
- 原项目是 PolyForm 非商业许可，不要把地址公开成公共下载服务
- 不要把任何平台账号 cookie 写进代码或仓库；会员音质如需 cookie，
  只通过部署平台的环境变量注入
