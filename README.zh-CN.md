<div align="center">

# pi-btw-auto

**在 [pi](https://pi.dev) 里旁支提问，自己挑模式，便宜的问题就花便宜的钱。**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) · 中文

</div>

<!-- TODO：放一段 GIF：主任务进行中 /btw 提问，再用 #N 把答案引用回主对话 -->

做到一半想问个问题，又不想打断主对话。`/btw <问题>` 会在一个隔离的 pi 进程里回答，主会话不受影响。

它和其他 `/btw` 插件不同的地方在于模式：

| 模式 | 做什么 |
|---|---|
| `auto`（默认） | 根据问题本身在下面两种里选一种 |
| `knowledge` | 不用任何工具直接回答，最便宜 |
| `investigation` | 带工具的只读调查，适合问仓库、git 状态、文件和日志 |
| `continuous` | 在对话树里选一个点，围绕它连续教学，并标出用到的证据 |

想指定模式就写 `/btw mode=knowledge …`（或 `investigation`、`continuous`）。

## 安装

```bash
pi install git:github.com/zzhan111/pi-btw-auto
```

然后 `/reload`。

## 命令

| 命令 | 作用 |
|---|---|
| `/btw <问题>` | 旁支提问 |
| 输入框里打 `#` | 选一条以前的 `/btw` 回答，以 `#N` 引用，作为只读参考注入主对话 |
| `/btw-view` | 搜索历史问答，用完整查看器打开（滚动、复制、fork） |
| `/btw-save` | 把当前 fork 会话里的问答存进 btw 库，并切回父会话 |
| `/btw-settings` | 每种模式的模型和思考强度、工具轮数上限、上下文预算 |

问答按项目存在 `.pi/btw/` 里，没把握的回答会被标出来。

## 开发

```bash
npm test   # 部分测试会离线启动 devDependencies 里的真实 pi CLI
```

## 许可证

MIT
