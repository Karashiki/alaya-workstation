# 员工的模型连接

创建项目经理、添加员工或打开「员工工位 → 工位档案 → 设置模型」，依次选择供应商、接入方式、模型。0.2.1 的 Codex、Gemini 和 DeepSeek 员工保留原连接。

## 选择驱动

下表列出工作站的预设和程序名。实际型号受地区、账号、套餐、模型部署和驱动版本影响。CLI 登录与 API 密钥分别配置。工作站不提供 Claude，不要将代理或本地模型别名指向该服务。

| 供应商 | CLI 命令 | API 模型示例 | 工作站 API 密钥环境变量 |
| --- | --- | --- | --- |
| OpenAI | `codex` | `gpt-6.2-sol`、`gpt-6.3-astra` | `OPENAI_API_KEY` |
| Google Gemini | `agy` | `gemini-4-neon`、`gemini-helium` | `GEMINI_API_KEY` |
| DeepSeek | `dsh`（Harness 开发者预览） | `deepseek-flash`、`deepseek-v4-pro` | `DEEPSEEK_API_KEY` |
| 通义千问 | `qwen` | `qwen3.7-plus`、`qwen4-max` | `QWEN_API_KEY` |
| Kimi | `kimi` | `kimi-k3.1-pro` | `KIMI_API_KEY` |
| 智谱 GLM | `zcode` | `glm-5.4` | `GLM_API_KEY` |
| MiniMax | `mcode` | `MiniMax-M4` | `MINIMAX_API_KEY` |
| Grok | `grok` | `grok-4.7` | `GROK_API_KEY` |
| 字节豆包 | `arkcli` | `doubao-seed-2-2-turbo-261215` | `DOUBAO_API_KEY` |
| 腾讯混元 | `codebuddy` | `hy4`、`hy4-flash` | `HUNYUAN_API_KEY` |
| OpenRouter | `opencode` | `openai/gpt-6.2-sol` | `OPENROUTER_API_KEY` |
| Ollama | `ollama` | `qwen3-coder-next` 或已安装的模型标签 | `OLLAMA_API_KEY`（可选） |
| LM Studio | `lms` | 本机服务公布的模型 ID | `LMSTUDIO_API_KEY`（可选） |
| 自定义供应商 | `opencode` | 自定义服务的模型 ID | 在员工设置中填写 |

## API 连接

1. 在员工表单中核对基础地址并填写密钥。OpenAI 与 Grok 使用 Responses，其他供应商使用 Chat Completions。自定义供应商可填写显示名和兼容地址，例如 `https://example.com/v1`。只允许 HTTPS 或本机回环 HTTP。
2. 「测试连接」查询模型目录，不发起生成，也不保存表单。服务未提供目录时可手填模型 ID。测试成功仅说明能查询目录，生成还受实际授权和额度限制。豆包等服务也可手动指定已部署的接入点 ID。
3. 保存后派发一条简短的文字任务，检查回复与用量。API 工位可以沟通、主持会议、拆单及交付文字。每份文本附件上限为 64 KB，正式任务的文字由工作站代存。

新连接默认使用供应商公开地址。员工密钥优先于工作站环境变量。工作站仅在对应供应商的默认地址使用环境密钥。修改地址需要重新填写密钥，本机免认证服务可留空。Windows 使用当前账号的 DPAPI 保护员工密钥。工作站不把连接和密钥同步到另一台电脑。

**更换供应商或接入方式前，请先完成或取消该员工正在执行、排队和暂停的任务。** 保存切换会清除旧 API 连接、密钥、原生会话和原驱动权限。保留历史记录和交付，后续任务可能使用已有上下文，请确认新供应商可接收这些资料。只更换同一驱动的模型时，已派发任务保留派发时的档位。

## CLI 与工程权限

使用启动工作站的系统用户安装并登录对应 CLI。检测到程序只代表本机可找到它。可通过程序路径环境变量指定绝对路径，例如 `QWEN_BIN`。新增驱动的变量名沿用上表的前缀，将 `_API_KEY` 换成 `_BIN`。Codex、Antigravity、OpenCode 分别使用 `CODEX_BIN`、`AGY_BIN`、`OPENCODE_BIN`。

- Codex 和 Antigravity 沿用原有原生会话与[执行权限](employee-runtime.md)。Codex 保留工作站出图能力。新增 CLI 使用单轮执行，由工作站提供历史上下文。
- 新增 CLI 默认在临时目录运行。支持工程操作的驱动可勾选「允许在正式任务中操作工程」。日常聊天、协调和消息分类仍使用临时目录。Ark CLI、Ollama 和 LM Studio 使用文本推理。
- **临时目录不能隔离本机文件或网络。** 工具权限依赖各 CLI 的实现及本机设置。Kimi 非交互模式在工程中可自动执行命令、修改文件。仅为可信项目启用工程访问。Grok、ZCode、Ark CLI 通过命令行参数接收任务，参数可能被本机进程查看，并受系统长度限制，长上下文建议选择 API。
- DeepSeek Harness 使用 `DEEPSEEK_API_KEY`。ZCode 使用已选的智谱供应商或 `GLM_API_KEY`。Kimi Code CLI 的模型名称按本机配置填写。CodeBuddy 需要先在本机配置可用的混元模型。
- 自定义 CLI 使用本机 OpenCode 已配置的供应商，填写 `provider/model`。OpenRouter 使用其目录中的完整模型 ID。服务端代理的内部转发由服务运营者控制，工作站无法核验未披露的转发。

## 本地模型

先在 Ollama 安装模型，或在 LM Studio 加载模型并启动本地服务。选择 API 后，Ollama 默认地址为 `http://127.0.0.1:11434/v1`，LM Studio 为 `http://127.0.0.1:1234/v1`。用「测试连接」读取实际模型列表。选择 CLI 时请先确认 `ollama` 或 `lms` 可用，并填入对应模型 ID。

含新增驱动或 Gemini Helium 在岗员工的项目需要 0.2.2 或更高版本接管。两端分别配置模型连接和权限。跨设备交接不会自动授予新设备 CLI 工程访问权。
