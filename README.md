# SwiftTranslate · 高速沉浸式网页翻译扩展

零构建步骤、纯 ESM、基于 Chrome Manifest V3 的高并发流式沉浸式双语网页翻译与划词取义浏览器插件。

## 核心特性

- **微窗口攒批与自适应并发**：16ms 微时间窗汇总视口段落，支持 1–20 可配并发、视口优先级排队、错峰发车间隔与自适应拆批，避免首屏并发槽被单段微请求占满。
- **抗 HTTP 429 冷却重试**：同波次 429 去重降速 + `retry-after` / 指数退避自动重试，显著缓解共享资源池 TPM 限流。
- **SSE 流式边译边显**：基于 `chrome.runtime.connect` 长连接实时推送翻译增量，支持取消请求时通过 `AbortController` 真正中止后台 `fetch`。
- **内联标签无损保留**：将段落中的 `<a>`、`<code>`、`<strong>`、`<br>` 等保护为 `[[tN]]` / `[[cN]]` / `[[vN]]` 占位符整段发送，局部缺失仅补翻单段。
- **双协议 AI 支持**：原生支持 OpenAI Chat Completions (`/v1/chat/completions`) 与 Responses API (`/v1/responses`)，支持中转站动态 DNR `User-Agent` 白名单改写与模型自动拉取。
- **语境划词取义**：划词后智能区分「单词/短词组（带上下文词典释义）」与「长句/段落（流式翻译）」，支持图标点击、自动弹出、`Alt+Shift+T` 与右键菜单触发。
- **双层持久化缓存**：L1 内存 Map + L2 IndexedDB 持久化缓存（按引擎/模型/Prompt/温度加盐），二次打开秒出。

## 安装方法

1. 克隆本仓库：
   ```bash
   git clone https://github.com/1194868144/swift-translate.git
   ```
2. 打开 Chrome 浏览器访问 `chrome://extensions`，开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本仓库根目录（包含 `manifest.json` 的目录）。
4. 打开扩展 **设置页**，填写接口地址、API Key 与模型名称并点击 **测试连通性** 验证。

## 快捷键

- `Alt+T`：开启 / 关闭当前页面双语翻译
- `Alt+Shift+T`：触发划词取义 / 翻译选中文本
