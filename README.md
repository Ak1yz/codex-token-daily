# Token-daily —— 按项目和逐个对话拆分 token 用量的 Codex 插件

在 Codex 内查看本机 token 用量，左侧栏按钮一点就开。可以按项目看，再展开到项目里的每个对话。数据全部来自本机会话记录：全程本地只读，零网络请求。

## 功能

- 今日 / 近 7 天 / 近 30 天 / 全部合计
- 每日折线图，每个点直接标注数值
- 按项目拆分，再展开到项目内的每个对话
- 明细表：未缓存输入、缓存读、输出、推理、总量、请求次数
- API key 登录的会话同样统计，不依赖订阅额度接口

## 要求

- Codex 桌面版（支持插件 / MCP Apps）
- Node.js 18 以上，且 `node` 在 PATH 里

## 安装

```bash
codex plugin marketplace add Ak1yz/codex-token-daily
codex plugin add token-daily@token-daily-market
```

装完完全退出 Codex 再打开，左侧栏会出现双星图标的 **Token-daily**。

## 使用

点左侧栏的 Token-daily 按钮，或在对话里说「打开 token 用量面板」。面板在 Codex 内以独立窗口打开，不会挤压当前窗口。

## 数据与隐私

- 只读 `~/.codex/sessions` 下的 `*.jsonl`，只解析 `token_count` 事件里的数字
- 不调用任何模型，不上传任何数据（面板 CSP 的 `connectDomains` 为空）
- 增量缓存写在本地：Windows 是 `%LOCALAPPDATA%\CodexTokenDaily\cache.json`，其它系统回落到家目录
- 删掉 `cache.json` 会触发一次全量重扫
- 面板里显示的项目路径和会话标题只在本机渲染

## 统计口径

每个 `token_count` 事件取增量累加：

| 指标 | 来源 |
| --- | --- |
| 未缓存输入 | `input_tokens` − `cached_input_tokens` |
| 缓存读 | `cached_input_tokens` |
| 输出 | `output_tokens` |
| 推理 | `reasoning_output_tokens` |
| 总量 | `total_tokens` |
| 请求 | `token_count` 事件条数 |

按事件时间戳归入本地时区的自然日。

## 卸载

```bash
codex plugin remove token-daily
```

## 许可

MIT。非 OpenAI 官方插件。
