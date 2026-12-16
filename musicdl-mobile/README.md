# 声轨 · musicdl 手机版（PWA）

把 [CharlesPikachu/musicdl](https://github.com/CharlesPikachu/musicdl) 自带的 Web 播放器
（`examples/claudeai-modern-web-music-player`）改造成**手机优先的 PWA**：
顶部大搜索框、音乐源横滑 chips、歌曲卡片列表、底部迷你播放器、
全屏播放页（同步歌词）、下载抽屉，可「添加到主屏幕」像 App 一样打开。

后端沿用原项目的 Flask 接口契约：SSE 流式搜索（逐条出现）、音频 Range 代理、
封面/歌词接口、下载进度 SSE。音乐源默认开启酷我、波点、网易云、JOOX、5sing、街声、Jamendo；
QQ、千千线上播放解析实测 0/6、咪咕/酷狗/汽水搜索返回空，默认关、保留可手动开启。
可播验证搜索（2026-12-16 v7）：元数据多源并行后，按相关性+源可靠性优先并行预解析
并真实拉取音频首字节验证，验证通过才显示、解析不出的直接过滤（上限 100 首可播/180 次尝试）；
resolve 硬超时 8 秒，播放失败自动跳下一首，后台预解析下一首。状态显示真实可播数量，
结果缓存 30 分钟二次秒出。
界面为完整 App 结构：首页（分类胶囊+专辑卡片横滑 carousel+瓷砖+全部歌曲）/ 搜索 /
我的（最近播放、收藏、下载、设置）。v7 按 Orbix Studio 克制标准化逻辑改版为浅色干净
+ 白色真毛玻璃（强 backdrop blur、单强调色、大标题、统一圆角/间距），顶栏去掉标题文字。

界面为深色玻璃态（glassmorphism）：深蓝黑底 + 四角 Mesh 光斑、半透玻璃面、
1px 渐变描边与顶部内高光；顶栏/迷你播放器/下载抽屉用 `backdrop-filter` 毛玻璃，
歌曲卡片只用半透 tint 以保证长列表滚动流畅；全屏播放页以当前封面模糊放大作环境光。

> ⚠️ 许可与版权：原项目采用 **PolyForm Noncommercial License 1.0.0**，仅限非商业用途
> （见同目录 `LICENSE`）。本工具仅供个人学习研究，请尊重版权与各音乐平台条款，
> 不要用于商业分发或公开提供下载服务。

## 目录结构

```
musicdl-mobile/
├── app.py                  Flask 后端（接口契约与原 Web 版一致，另加 PWA 路由）
├── requirements.txt        精简部署依赖（启用源所需，云端只装这一个文件）
├── Dockerfile / docker-compose.yml / DEPLOY.md   部署到局域网/云服务器的现成配置与说明
├── static/
│   ├── index.html          手机优先界面结构
│   ├── style.css           深色主题、100dvh、安全区适配
│   ├── app.js              搜索/播放/歌词/下载/MediaSession/PWA 安装
│   ├── manifest.webmanifest
│   ├── sw.js               Service Worker（只缓存应用外壳，绝不缓存 /api/）
│   └── icons/              192 / 512 / maskable / apple-touch 图标
├── screenshots/            手机视口验证截图
└── downloads/              下载文件落盘目录（运行时生成，已 gitignore）
```

musicdl 本体**不打包**在本项目里：运行时从本地原仓库导入，
默认路径为与本项目同级的 `../musicdl`，可用环境变量 `MUSICDL_REPO` 指定其他位置。

## 本地运行

前置：Python 3.10+，且原仓库已下载到 `../musicdl`（与本项目同级）。

```bash
cd ~/workspace/projects/musicdl-mobile
python3 -m venv .venv
source .venv/bin/activate

# 精简部署依赖（只含启用源所需，不要装 ../musicdl/requirements.txt 全量大包）
pip install --no-cache-dir -r requirements.txt

# 3) 启动（默认监听 0.0.0.0:8765）
python app.py
```

启动后：

- 电脑浏览器打开 `http://127.0.0.1:8765`
- 手机与电脑连**同一个 Wi-Fi**，手机浏览器打开 `http://<电脑局域网IP>:8765`
  （局域网 IP 可在电脑上用 `ip addr` / `ipconfig` 查看；如打不开，检查电脑防火墙是否放行 8765 端口）

### 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8765` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址（只想本机访问可设 `127.0.0.1`） |
| `MUSICDL_REPO` | `../musicdl` | musicdl 原仓库路径 |
| `MUSICDL_DOWNLOAD_DIR` | `./downloads` | 下载文件目录 |
| `MUSICDL_SEARCH_SIZE` | `100` | 每个源元数据搜索最多条数 |
| `MUSICDL_PAGE_SIZE` | `50` | 每页条数（多页并行） |
| `MUSICDL_SEARCH_CACHE_TTL` | `1800` | 同关键词全量搜索缓存秒数 |
| `MUSICDL_SOURCE_TIMEOUT` | `20` | 单源搜索超时秒数 |
| `MUSICDL_MOCK` | 关 | 设为 `1` 进入演示模式（本地示例曲目，仅供验证界面，见下） |
| `MUSICDL_ACCESS_PASSWORD` | 空 | 设置后打开页面需先输密码（cookie 长期记住（10 年，浏览器实际上限约 400 天））；公网部署务必设置，局域网自用可不设 |

### 演示模式（无外网验证界面）

```bash
MUSICDL_MOCK=1 python app.py
```

搜索任意关键词会返回本地生成的示例曲目（正弦波音频 + 示例歌词），
可完整验证卡片列表、播放、歌词、下载与 PWA 外壳；**不是真实音乐**，真实使用请勿开启。

## 手机上安装为 PWA

PWA 的「安装到主屏幕」和 Service Worker 需要**安全上下文**（HTTPS 或 localhost）。
局域网 `http://192.168.x.x:8765` 在多数安卓浏览器里只能当普通网页用，无法正式安装；
界面本身不受影响，照常搜索播放。想要完整安装体验，任选其一：

1. **HTTPS 部署**：把后端部署到带 HTTPS 的服务器/域名后，手机打开网址，
   浏览器菜单里选「安装应用 / 添加到主屏幕」，或点页面右上角出现的「安装到主屏幕」按钮。
2. **本地转发**：用 `adb reverse tcp:8765 tcp:8765` 把手机的 localhost 转发到电脑，
   手机打开 `http://127.0.0.1:8765` 即可满足安全上下文（需 USB 调试）。
3. iPhone Safari：分享菜单 →「添加到主屏幕」（同样建议 HTTPS）。

安装后为 standalone 全屏打开，深色主题，锁屏/通知栏可通过 MediaSession 控制播放。

## 下载说明

点歌曲右侧下载按钮后，文件先由后端下载到电脑的 `downloads/<来源>/`，
进度在右上角下载抽屉里实时显示；完成后点「保存到本地」把文件存进手机。

## 后续打包 APK 的思路（第二阶段，未做）

1. **先有可公网访问的 HTTPS 后端**：APK 本质是 WebView/TWA 壳，musicdl 的 Python
   后端仍需跑在服务器上（自有 VPS、家里电脑内网穿透等），并做好访问控制，
   避免变成公开的音乐下载服务（许可与版权风险）。
2. **壳的选择**：
   - TWA（Trusted Web Activity）：PWA 满足条件后用 Bubblewrap 打包，体积小、更新靠网页；
   - Capacitor / 普通 WebView：把 `static/` 打进 APK，接口地址指向后端域名，
     可进一步接原生下载、通知栏播放控制等插件。
3. **需要补的东西**：后端域名与 HTTPS 证书、APK 签名密钥、应用图标/启动图、
   下载到手机本地目录的权限处理、后台播放与通知栏控制的原生适配。

## 已知限制

- 搜索速度取决于各音乐平台网络，慢的源会逐条晚到，超时会在界面上提示。
- 部分歌曲的直链可能过期或受平台限制，播放/下载失败时重新搜索即可。
- 会员音质需要给对应源配置 cookies（同 musicdl 官方文档），本项目未内置任何账号信息。
- 曲目 token 存在后端内存中，服务重启后需重新搜索。

## 动效设计（8 个）

参考抖音视频《AI编程设计：8个动效设计让App和小程序交互质感拉满》的动效思路，
纯 CSS/JS 落地（无动画库），全部尊重 `prefers-reduced-motion`，以 transform/opacity 为主：

| # | 动效 | 落点 |
|---|---|---|
| 1 | 3D 倾斜光影面板 | 全屏播放页大封面跟随触点微倾（≤6°）+ 镜面高光，松手弹簧回正；正在播放卡片轻量版 |
| 2 | 流体胶囊形变 | 搜索按钮进入「搜索中」胶囊延展；下载按钮 下载→转圈进度→✓完成 胶囊形变 |
| 3 | 共享元素无缝展开 | 迷你播放器封面克隆飞行放大到全屏大封面，返回反向收缩（FLIP，降级为淡入上滑） |
| 4 | 磁吸 + 滚动码表 | 进度拖动时间气泡 + 数字翻滚，靠近歌词行时间点磁吸吸附并高亮该行 |
| 5 | 阻尼弹性抽屉 | 下载抽屉可拖拽，橡皮筋阻尼，半屏/全屏/关闭三锚点 + 速度判定 |
| 6 | 动态弥散光晕边框 | 正在播放卡片与大封面 conic 旋转描边 + 呼吸背光，暂停时减弱停止 |
| 7 | 弹簧交错入场 | 搜索结果逐条流式出现时 50ms 错峰弹性滑入 |
| 8 | 弹性微缩触觉反馈 | 所有按钮/卡片按压 scale(0.96) + 内阴影，释放超调回弹；关键操作 `navigator.vibrate(10)` |
