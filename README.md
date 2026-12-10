# 3D CAD 局域网审阅台 · cad-review-tool

一个**零 Python 外部依赖、局域网完全离线可用**（Python 3.10+ 标准库 + 内置 MIT Three.js 原生 ES Modules）、专为 **3D 打印建模与 AI 迭代工作流** 打造的局域网 3D 模型审阅与三维坐标打点批注平台。

> A zero-dependency local/LAN **3D CAD Review Studio** built with Python 3 stdlib and offline ES Modules (Three.js) — inspect `STEP / GLB / STL / XBF / 3MF` models on MacBook, iPad mini, or iPhone, drop **exact 3D millimeter surface pins `@(X, Y, Z) mm`** with part names & camera viewpoints, measure point-to-point distances, and copy structured feedback straight back to your AI CAD assistant.

---

## 核心特性 / Features

- **跨设备局域网审阅（MacBook · iPad mini · iPhone）**
  - 绑定 `0.0.0.0:8766`，同 Wi-Fi（或 Tailscale）下的 iPad / 手机浏览器直接访问，无需安装 App；内置离线 Three.js 运行时，**完全不依赖公网 CDN**。
  - 自适应布局：桌面三栏定高工作台；iPad 横屏左侧自动变为滑出抽屉，让 3D 画布占据最大视野；触控设备按钮自动扩大至 `≥ 44×44 px`。
- **多格式原生支持（CAD 零件树 + Bambu 切片 `.gcode.3mf` 审阅）**
  - 支持直接浏览 **`.glb` / `.stl`**；检测到本机已安装 [`text-to-cad` (`cad`)](https://texttocad.dev) 时，点击 **`.step` / `.stp` / `.xbf` / `.3mf`** 自动按需转码为保留零件名与 PBR 颜色的 `.glb` 并按文件 mtime 持久化缓存（首次约 0.5–1.5 秒，后续秒开）。
  - **原生切片审阅（`.gcode.3mf`）**：无需打开 Bambu Studio，直接解析多盘信息、预估时长/耗材克重/AMS 颜色、内置 `plate_*.png` / `top_*.png` 摆盘渲染图，自动给出 **0 支撑 / 0 Brim / 越界 / AMS 上料** 红线体检徽章，并在 `256×256 mm` 虚拟热床上实时渲染 3D 分层刀路（支持 `G0/G1/G2/G3` 圆弧插补、60fps 层高剖切滑块、以及「只看支撑 / 只看 Brim / 只看悬垂」一键排查模式）。
- **精确三维坐标打点批注（3D Surface Pin Annotations）**
  - 切换到「📍 3D 标记」模式：拖动仍可自由旋转缩放，**单指轻点模型任意表面**即落点，自动记录：
    - 精确 CAD 毫米三维坐标 **`(X, Y, Z) mm`**（`+Z` 向上，与 STEP / build123d 坐标系严格一致）
    - **表面法向向量**与**所属零件名**（STEP/GLB 装配体自动识别）
    - **当前相机视角快照**（点击右侧批注或画布上的 `#1, #2` 编号图钉，相机自动平滑飞回当时审阅角度）
  - 批注持久化保存在模型同目录 `cad_review_notes.json` 中，iPad 上保存多条批注后，MacBook 端实时同步可见。
  - **一键复制给 AI**（兼容 HTTPS 与局域网 HTTP iPad Safari 剪贴板）：
    ```text
    3D 模型审阅反馈（demo_clamp / Active/demo_clamp/STEP/clamp_assembly.step · 包络 42.0×120.5×68.0 mm）：
    1. [尺寸修改] 零件 `clamp_jaw` @ (X=-9.60, Y=27.50, Z=19.00) mm [法向 -1.00, 0.00, 0.00]：夹耳壁厚再加厚 1mm，拧紧更结实
    2. [测距参考] 零件 `clamp_jaw` @ (X=0.00, Y=-28.10, Z=10.00) mm [测距 16.90 mm: P1(0.0, -19.6, 10.0) mm → P2(0.0, -36.5, 10.0) mm, Δ=(0.00, -16.90, 0.00)]：确认此处与悬臂净空足够
    ```
- **实用工程检视工具**
  - **📏 两点测距**：轻点任意两点实时显示毫米直线距离与 `ΔX/ΔY/ΔZ`，并可直接保存为批注。
  - **零件树隔离/隐藏**：装配体可在右侧「零件树」单独隐藏外部壳体或隔离某零件，深入内部打点。
  - **轮廓线 / 半透明透视 (X-Ray) / 线框 / 毫米网格 / 六视图预设** + 深浅色主题切换。

---

## 快速开始 / Quick Start

需要 **Python 3.10+**（可选安装 `cad` / `text-to-cad` 以启用 `.step / .stp / .xbf / .3mf` 在线预览）。

```bash
# 直接指定 3D 项目根目录启动
python3 cad_review_server.py --root /path/to/your/3d_projects --port 8766

# 或使用配置文件启动
cp config.example.json config.json
# 编辑 config.json 中的 projects_root
python3 cad_review_server.py --config ./config.json
```

启动后在 iPad / 手机浏览器打开终端输出的局域网地址：
- Bonjour：`http://<your-mac>.local:8766`
- 局域网 IP：`http://<LAN-IP>:8766`

### macOS 开机后台自启（LaunchAgent）

```bash
./scripts/install_launchagent.sh --root /path/to/your/3d_projects --port 8766
```

---

## 快捷键 / Keyboard Shortcuts

- `V`：浏览旋转模式 · `P`：3D 标记模式 · `M`：两点测距模式
- `1`~`5` / `F`：等轴 / 前 / 右 / 顶 / 后视图 / 居中缩放
- `[` / `]`：折叠或展开左侧项目栏 / 右侧批注栏
- `R`：重新扫描项目目录
- `Cmd/Ctrl + Enter`：快捷保存批注 · `Esc`：清除选点并退出标记/测距模式

---

## 运行测试 / Tests

```bash
python3 -m unittest discover -s tests -v
```

---

## 目录结构 / Architecture

```text
cad-review-tool/
├── cad_review_server.py            # CLI 启动入口
├── config.example.json             # 脱敏示例配置
├── server/
│   ├── config.py                   # 配置加载 (CLI > Env > JSON) + 局域网/Bonjour 地址探测
│   ├── converter.py                # 按需 STEP/XBF/3MF -> GLB 转码缓存 + STL/GLB 头探测
│   ├── slicer.py                   # .gcode.3mf 多盘审计 + G0/G1/G2/G3 刀路解析与 CRG1 二进制缓存
│   ├── notes.py                    # 线程安全 cad_review_notes.json 持久化与三维坐标校验
│   ├── scanner.py                  # 支持分级 (Active/Archive/Downloads) 与平铺目录的缓存扫描器
│   ├── http_utils.py               # 路径沙箱、ETag/304、gzip 压缩与流式响应
│   └── app.py                      # ThreadingHTTPServer 与 REST/SPA 路由
├── static/
│   ├── index.html                  # 语义化三栏审阅台（离线 importmap）
│   ├── css/                        # tokens / layout / viewport / components
│   ├── js/                         # api / a11y / viewer3d / comments-panel / main
│   └── vendor/three/               # 离线 MIT Three.js ESM 运行时
├── scripts/install_launchagent.sh  # macOS 后台常驻安装脚本
└── tests/                          # stdlib unittest 单元与 HTTP 集成测试
```

## License

[MIT](./LICENSE)
