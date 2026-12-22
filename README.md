# 3D CAD 局域网审阅台 · cad-review-tool

一个**零 Python 外部依赖、局域网完全离线可用**（Python 3.10+ 标准库 + 内置 MIT Three.js 原生 ES Modules）、专为 **3D 打印建模与 AI 迭代工作流** 打造的局域网 3D 模型审阅与三维坐标打点批注平台。

> A zero-dependency local/LAN **3D CAD Review Studio** built with Python 3 stdlib and offline ES Modules (Three.js) — inspect `STEP / GLB / STL / XBF / 3MF` models on MacBook, iPad mini, or iPhone, drop **exact 3D millimeter surface pins `@(X, Y, Z) mm`** with part names & camera viewpoints, measure point-to-point distances, and copy structured feedback straight back to your AI CAD assistant.

---

## 审阅工作流 / Features

### 找到模型

- 在 MacBook、iPad mini 或手机浏览器访问同一台服务。采用全屏画布搭配悬浮磨砂玻璃控件的极简空间布局（桌面可一键收起左右浮层面板），默认跟随系统深/浅色模式并支持手动切换；iPad 横屏可从左侧抽屉打开项目，手机自动切换底部检查器。触屏控件至少为 `44 × 44 px`。顶栏可切换工具、主题、查看局域网地址和快捷键帮助。
- 项目库按最近更新时间排列，显示文件数量、格式、更新时间和未解决批注数。进入项目即按子目录展开模型和切片。可折叠分组、按名称或路径搜索、筛选模型或切片，也可点击文件夹按钮逐级浏览。
- 直接浏览 `.glb`、`.stl`。安装本机 `cad` 后，`.step`、`.stp`、`.xbf`、普通 `.3mf` 按需转为 GLB 并缓存。加载过程中显示当前阶段，失败可原地重试。地址栏的 `?file=` 指向当前文件，便于在另一台设备上打开。

### 检查几何与装配

- 在视口下方切换透视、正交和六个预设视角。按 `F` 按当前方向居中适配。右侧可分别切换轮廓线、半透明透视（X-Ray）、线框、毫米网格与图钉。
- 左上角的 **X、Y、Z** 可同时启用。滑块按 CAD 坐标显示毫米位置，反转按钮切换保留侧。点击「剖切」收起或展开滑块，复位按钮清除所有剖切面。切换文件自动复位。剖切是视口裁剪，拾取会跳过被裁掉的表面。
- 在「零件」页搜索零件路径，悬停列表项可透过外壳定位零件。在模型上悬停会高亮对应行。可单独显隐、点击名称或独显按钮隔离零件，再次点击恢复独显前的可见集合。
- 打开 `.gcode.3mf` 后按盘审阅时间、耗材克重、AMS、支撑、Brim、悬垂、边界及摆盘图。拖动层高滑块或逐层调整，快速聚焦支撑、Brim、悬垂与桥接。在「刀路类型」中单独切换各类路径。服务端直接解析 `G0/G1/G2/G3` 和多盘数据。

### CAD 门禁报告

服务端从当前项目根目录只读查找 `reports/<模型主文件名>.cad.json`。例如 `STEP/housing.step` 对应同项目的 `reports/housing.cad.json`。找到有效报告后，模型标题旁显示门禁状态。点击可查看尺寸、DFM、干涉检查、STL 水密回读和警告明细。

接口为 `GET /api/cad-report/<模型相对路径>`。缺失、损坏、超过 4 MiB 或使用符号链接的报告会静默跳过。报告提供导出文件 SHA-256 时，服务端校验对应文件，若不匹配则标记「版本不符」。按名称匹配且缺少校验值时，弹窗会注明。审阅台只读取已有结果。

### 标点、测距与笔绘

- 顶栏选择「标点」，轻点模型表面记录毫米坐标（CAD 的 +Z 向上）、法向、零件路径、相机投影和剖切状态。选「测距」并点两处表面，查看直线距离与 ΔX、ΔY、ΔZ。点击批注中的坐标或视口图钉可飞回原视角。
- 选择「笔绘」后，先用手指调整视角，再用 Apple Pencil 或鼠标绘制自由线、箭头、圆形、矩形，也可开启手指绘制。出现笔迹后锁定视角，保存或清空后解锁。系统根据笔迹采样估算三维区域和涉及的零件，保存带模型背景的 PNG。点缩略图打开大图（Lightbox），可下载或跳回视角叠加草图（Ghost）。
- 右栏默认阅读批注。点击「新建批注」、落点、完成测距或画下第一笔会展开撰写区，保存或取消后收起。卡片支持原地编辑正文和标签、解决与重开、删除和单条复制。可组合使用「未解决 / 全部」和「全部 / 标点 / 笔绘」筛选，测距归入标点。
- **复制给 AI** 按钮显示当前文件全部未解决批注的条数。批量复制保留原编号、坐标、测量数据、笔绘区域及 PNG 路径，独立于列表筛选。单条复制可选已解决批注。局域网 HTTP 下自动尝试兼容复制，浏览器限制剪贴板时可在弹窗中手动复制。
- 批注保存在模型同目录的 `cad_review_notes.json` 中，草图存入 `cad_review_sketches/`。其他设备重新打开模型或刷新页面即可读取更新。

---

## 快速开始 / Quick Start

需要 **Python 3.10+**（可选安装 `cad` / `text-to-cad` 以启用 `.step / .stp / .xbf / .3mf` 本地转码预览）。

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

| 按键 | 操作 |
| --- | --- |
| `V` / `P` / `S` / `M` | 浏览、标点、笔绘、测距 |
| `1` / `2` / `3` | 等轴、前视图、右视图 |
| `4` / `5` / `6` | 顶视图、后视图、底视图 |
| `F` | 居中适配当前方向 |
| `[` / `]` | 切换项目栏或抽屉、右侧检查器 |
| `R` | 重新扫描项目目录 |
| `?` | 打开快捷键速查 |
| `Cmd/Ctrl + Enter` | 在正文输入框中保存新批注或当前编辑 |
| `Esc` | 关闭当前弹窗、刀路类型、抽屉或编辑区，或退出工具并清除选点与未保存笔迹 |

---

## 运行测试 / Tests

```bash
python3 -B -m unittest discover -s tests -v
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
│   ├── reports.py                  # 同项目 CAD 门禁报告只读匹配及导出校验
│   ├── scanner.py                  # 支持分级 (Active/Archive/Downloads) 与平铺目录的缓存扫描器
│   ├── http_utils.py               # 路径沙箱、ETag/304、gzip 压缩与流式响应
│   └── app.py                      # ThreadingHTTPServer 与 REST/SPA 路由
├── static/
│   ├── index.html                  # 全屏悬浮空间审阅台（离线 importmap）
│   ├── css/                        # tokens / layout / viewport / components
│   ├── js/                         # api / a11y / icons / viewer3d / sketch-pad / comments-panel / report / main
│   └── vendor/three/               # 离线 MIT Three.js ESM 运行时
├── scripts/install_launchagent.sh  # macOS 后台常驻安装脚本
└── tests/                          # stdlib unittest 单元与 HTTP 集成测试
```

## License

[MIT](./LICENSE)
