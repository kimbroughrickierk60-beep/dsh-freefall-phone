# dsh-freefall-phone

DSH Go 原生插件：把 Freefall 式的“观察屏幕 → 规划模型流式输出命令 → 执行 → 再观察”循环，放到手机操控里。

纯 JavaScript，在 Android arm64 上直接运行，不需要 x86_64 二进制，也不修改 DSH Go 的手机操控协议。

## 工具

| 工具 | 作用 |
|---|---|
| `freefall_run(...)` | 在一次工具调用里循环规划并操作手机，直到 `done` 或 `handoff` |
| `freefall_probe` | 只读：连一次手机操控桥并读取当前屏幕，用于排查 |

`freefall_run` 参数：

| 参数 | 说明 |
|---|---|
| `goal` | 要完成的手机任务（必填） |
| `max_rounds` | 最多规划几轮，默认 8，范围 1–20 |
| `planner_provider` / `planner_model` | 指定规划模型（需同时提供）；默认优先用 `deepseek-account/deepseek-flash`，找不到则用当前对话模型 |
| `detail` | 读屏时是否附带坐标，默认 `false` 更快 |
| `max_tokens` | 规划模型单轮最大输出 token，默认 1024 |

返回结果的 `timings` 给出 `total_ms`、`screen_ms`、`plan_ms`、`action_ms` 的拆分。

## 循环怎么跑

1. 通过现有手机操控桥读取当前屏幕；
2. 用规划模型流式输出命令（默认快模型、最低推理档、输出上限 1024 token）；
3. 可用 `run` 把可预见的连续步骤打包成一次手机原生执行（简单语法：`run open "设置" ; press home`，最多 12 步）；同一轮输出的多个连续动作也会自动合并；
4. 动作结果自带的新屏幕直接作为下一轮观察，不再额外读屏；
5. 相同动作重复且屏幕内容没有变化时跳过，并提示模型换策略；
6. 模型输出 `done` 或 `handoff` 时结束。

手机正被另一个对话占用、屏幕关闭或锁定时会立即返回 `needs_user`，不会反复等待。

### 支持的命令

```text
tap N | tap "文字"
longpress N
type "文字" | type N "文字"
press back|home|recents|notifications
scroll up|down [N]
open "应用名或 URL"
wait 毫秒
run open "设置" ; tap "WLAN" ; press home
done "总结"
handoff "原因"
```

## 安全

- 动作全部仍走 DSH Go 手机操控的原生确认、应用名单和密码/支付限制。
- 需要登录、验证码、付款或不确定时，模型会输出 `handoff`，交给用户。
- 密码框、验证码和支付信息不会被插件自动填写。
- 插件只读取 `dsh-go/phone-caller` 桥并与规划模型通信，不引入外部服务。
- 规划提示要求总结不输出账号名、手机号、地址等个人信息（用「账号信息」等泛称）；`freefall_run` 返回的 `log` 只保留动作状态，不回显原始屏幕文本。

## 界面

- 输入框上方有 **Freefall 手机** 状态条和说明面板。
- **Freefall** 胶囊点一下会插入“用 Freefall 手机模式完成这个任务：”，补上目标发送即可。
- 模型也可以直接调用 `freefall_run`。

## 环境要求

- DSH Go（Android arm64），已开启**手机操控**，保持屏幕亮着、解锁。
- DSH 引擎 0.3.0-rc.2 使用的 profile（`web`）。
- 插件 import 了 `@deepseek-ai/dsh-tools`，所以 `package.json` 的 `peerDependencies` 必须保留。

## 安装

```sh
dsh plugin --profile web add /path/to/dsh-freefall-phone
# 或
dsh plugin --profile web add github:kimbroughrickierk60-beep/dsh-freefall-phone
```

安装后在 App 的「引擎」页重启引擎。修改 `lib/` 后的代码同样需要重启引擎。

## 实测

在 Android arm64 手机上，规划模型 `deepseek-flash`：

- `freefall_probe`：169ms。
- 只读观察桌面：834–1161ms（读屏约 0.1–0.3s，规划约 0.7–0.9s）。
- “打开系统设置 → 按 home → 读取桌面并总结”：2 轮、1 条命令 `run open "设置" ; press home`，总耗时约 4.1–4.2s；其中规划约 1.5–1.7s、手机动作约 2.3–2.5s、读屏约 0.2s。
- 主要耗时是模型首 token（约 0.8s/轮）和手机动作（约 1.1s/次）；插件层已省掉多余的读屏和轮次。

## 开发

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs "$PWD" --load
dsh plugin --profile web add "$PWD"
```

## 许可

MIT
