# 拾字 SHIZI

截屏取字，原文与译文并排成页。一个常驻托盘的小工具：框选屏幕上的任意区域，自动识别文字并翻译，历史记录随时可翻。

## 功能

- 框选截图：全屏遮罩上拖拽选区，`Esc` 取消
- 两种触发方式（二选一）：
  - 鼠标：长按中键 / 侧键，按住时长可调（300–1200ms）
  - 键盘：全局组合键（默认 `Ctrl+Alt+O`，可自行修改）
- 识别 + 翻译一次完成，结果页左右双栏对照，可分别复制原文/译文
- 保持布局：按图片中的视觉行还原原文换行，译文与原文逐行对齐；模型返回行数不一致时自动逐行重译兜底
- 历史记录：首页展示最近记录，可查看全部；从历史进入结果页可一键返回历史
- 多服务商支持，可在设置中切换并填写各自的 Key
- 托盘常驻：关闭窗口收进托盘，右键托盘可退出
- 翻译失败也保留原文，并在结果页提示原因
- 限流倒计时、欠费/权限/模型下线等错误的中文提示

## 支持的服务商

| 服务商 | 识别模型 | 翻译方式 | 额度说明 |
| --- | --- | --- | --- |
| 智谱 | `glm-4.6v-flash`（失败自动回退 `glm-4v-flash`） | 同一视觉模型完成 | `glm-4.6v-flash` 免费 |
| 讯飞 | 通用文档识别（OCR 大模型） | 讯飞机器翻译 | 识别按量计费；机器翻译需在控制台领取免费包（200 万字符） |
| 硅基流动 | `deepseek-ai/DeepSeek-OCR`、`PaddlePaddle/PaddleOCR-VL-1.5` | `tencent/Hunyuan-MT-7B` | 两个 OCR 模型免费，翻译模型免费 |
| 通义百炼 | `qwen3.8-omni-flash` | 同一视觉模型完成 | 100 万试用 tokens（90 天），到期后按量计费 |

说明：

- 通义、智谱属于“一次调用同时识别并翻译”，不需要额外的翻译模型；文字翻译也直接使用设置里填写的模型（仅硅基流动的专用 OCR 模型会自动改用翻译模型）。
- 讯飞、硅基流动的 OCR 模型只负责识别，翻译由单独的翻译服务/模型完成。
- 讯飞的 OCR 结果按接口返回的 `textline` 节点还原图片中的每一行；百炼、智谱的视觉模型按视觉行成对返回原文和译文。硅基流动的 `DeepSeek-OCR` 只接受固定提示词，换行以模型自身输出为准。
- 模型名称可在设置里直接手动输入（不再限于下拉清单），填写对应厂商控制台里可用的模型 ID 即可。
- 识别请求默认关闭思考模式（智谱视觉模型传 `thinking: disabled`，通义 `qwen3` 及百炼 `kimi-k3/k2.6` 传 `enable_thinking: false`），Kimi 模型不传固定的 `temperature`。
- 保持换行不依赖思考模式：模型只负责按行输出，行数校验、逐行兜底和讯飞 textline 还原由程序完成，关闭思考模式即可，速度更快。

## 环境要求

- Node.js 18+（建议 20/22 LTS）与 npm
- Windows 10+ / macOS 10.15+ / Linux
- macOS 需要授予「屏幕录制」权限；使用全局鼠标监听还需「辅助功能」权限
- Linux 建议使用 X11 会话；Wayland 下全局鼠标/键盘钩子通常不可用，可用托盘菜单截图

## 快速开始

```bash
npm install
npm run dev      # 开发模式（Vite + Electron 热更新）
npm run start    # 构建后直接运行
npm run build    # 仅构建前端
```

## 打包

```bash
npm run dist:win           # Windows x64 安装包（NSIS，可选安装目录）
npm run dist:mac           # macOS dmg（arm64 + x64）
npm run dist:linux         # Linux arm64 deb
```

Windows 产物输出到 `release/拾字-<版本>-安装包.exe`，其余产物输出到 `release/`。

注意事项：

- 原生模块 `uiohook-napi` 按平台自带预编译文件，无需本地编译
- deb 需在 Linux 上打包（依赖 fpm），dmg 需在 macOS 上打包；在 Windows 上只能产出 Windows 安装包
- deb 已声明 `libxtst6`、`libx11-6`、`libxrandr2`、`libxt6` 等依赖，`apt install ./拾字-<版本>-arm64.deb` 会自动补齐，缺少这些库时全局鼠标监听会启动失败
- macOS 未签名应用首次打开需右键打开，或在「隐私与安全性」中放行；修改屏幕录制权限后需重启应用
- 仓库当前没有配置代码签名：Windows 安装包未签名（首次运行可能出现 SmartScreen 提示），macOS 产物未签名/未公证

## 使用

1. 打开设置，选择服务商并填写 Key：
   - 讯飞需要 `APPID`、`APIKey`、`APISecret`
   - 其他服务商填写 `API Key`
2. 选择目标语言（简体中文 / English）
3. 选择触发方式，按提示录制鼠标键或键盘组合键
4. 长按鼠标键或按快捷键，拖拽框选文字区域
5. 在结果页查看原文与译文，可复制；首页和历史中可回看

## 本地数据

配置与历史保存在 Electron 的用户数据目录：

- `config.json`：服务商、Key（加密存储）、模型、目标语言、触发方式
- `history.json`：历史记录，最多保留 200 条

常见位置：

- Windows：`%APPDATA%\拾字\`
- macOS：`~/Library/Application Support/拾字/`
- Linux：`~/.config/拾字/`

## 目录结构

```text
electron/
  main.js            主进程：截图、托盘、全局快捷键、IPC、平台适配
  glm.js             识别/翻译服务商调用与错误映射
  storage.js         配置与历史读写、Key 加解密
  preload.js         渲染进程安全桥接
  assets/            应用图标与托盘图标
shared/
  providers.json     服务商预设（顺序、默认模型、说明）
src/
  App.vue            首页、加载、错误、结果、历史、设置等视图切换
  components/        WindowBar、ResultBook、HistoryDrawer、SettingsDialog
  capture/           框选遮罩页面
  lib/bridge.js      浏览器预览用的 mock 桥接
  styles.css         全局样式与设计变量
```

## 常见问题

- **讯飞报 `11200 licc failed`**：机器翻译未开通或未绑定当前应用。到讯飞控制台领取机器翻译免费包，并绑定与 OCR 相同的应用。
- **硅基流动报 `Model disabled`**：该模型已下线，改填当前可用的模型 ID。
- **通义报欠费 / 额度不足**：到阿里云费用中心充值，或在设置里改填其他有额度的模型 ID。
- **通义报 `Free quota exhausted` / `AllocationQuota.FreeTierOnly`**：该模型的免费额度已用完，且百炼控制台开启了「仅使用免费额度」。到百炼控制台关闭该模式并充值，或在设置里换一个有额度的模型（如 `kimi-k3.1-pro`）。
- **换行没有和图片一致**：模型对视觉行的识别本身可能有偏差（尤其 `DeepSeek-OCR` 固定提示词、表格/多栏排版）；译文与原文的行数对齐由程序保证，原文换行以模型识别出的视觉行为准。
- **提示没有识别到文字**：框选区域过小或没有文字，重新框选；极小区域会自动放大后再识别。
- **macOS 无法截图**：检查「系统设置 → 隐私与安全性 → 屏幕录制」是否勾选拾字，授权后重启应用。

## 技术栈

- Electron 32
- Vue 3 + Vite 5
- uiohook-napi（全局鼠标/键盘监听）
- 无 UI 组件库，界面为自绘的纸页风格
