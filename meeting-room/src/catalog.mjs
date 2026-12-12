// 内置目录：订阅类服务商（只通过官方命令行使用）和 API key 类服务商的模板。
// 结构参照 DSH（packages/client/ui-settings-models、packages/llm/llm-pi-ai）的服务商目录和按模型声明的推理档位。

// DSH ModelReasoningEfforts 打开开关后的初始档位：off 不发送任何值，其余默认发送和档位同名的值
export const INITIAL_LEVELS = ['off', 'low', 'medium', 'high'];
export const KNOWN_LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const defaultWire = level => (level === 'off' ? null : level);
export const initialEfforts = () => Object.fromEntries(INITIAL_LEVELS.map(l => [l, defaultWire(l)]));

const efforts = levels => Object.fromEntries(levels.map(l => [l, defaultWire(l)]));

// Claude 命令行没有列出模型的命令，内置一份常用目录，用户可以自己再加
const CLAUDE_EFFORTS = efforts(['low', 'medium', 'high', 'xhigh', 'max']); // claude --effort 接受的值
const CLAUDE_MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', reasoningEfforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', reasoningEfforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', reasoningEfforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
  { id: 'claude-fable-5-1', name: 'Claude Fable 5.1', reasoningEfforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
];

// Grok：模型目录由 `grok models` 获取；推理强度用 --reasoning-effort
const GROK_EFFORTS = efforts(['low', 'medium', 'high']);
const GROK_MODELS = [
  { id: 'grok-4.7', name: 'Grok 4.7', reasoningEfforts: GROK_EFFORTS, defaultEffort: 'medium' },
  { id: 'grok-4.7-build-fast', name: 'Grok 4.7 Build Fast', reasoningEfforts: GROK_EFFORTS, defaultEffort: 'medium' },
];

export const SUBSCRIPTIONS = [
  {
    id: 'claude', type: 'claude-cli', name: 'Claude', account: 'Claude 订阅（claude.ai）',
    loginHint: '会打开浏览器登录 claude.ai；如果网页上给出一串代码，把它粘贴到下面的输入框里。',
    models: CLAUDE_MODELS,
  },
  {
    id: 'grok', type: 'grok-cli', name: 'Grok', account: 'Grok 订阅（grok.com / x.ai）',
    loginHint: '用设备码登录：打开网址，输入设备码。',
    models: GROK_MODELS,
  },
  {
    id: 'codex', type: 'codex-cli', name: 'Codex', account: 'ChatGPT 订阅（Codex）',
    loginHint: '用浏览器登录 ChatGPT 账号（本机 127.0.0.1 回调）。会议室的 Codex 使用独立的 data/codex-home，不读取、不修改你的 ~/.codex。',
    models: [], // 由 `codex debug models` 获取
  },
];

// API key 类服务商目录（DSH "第三方模型提供商"）
export const API_CATALOG = [
  {
    id: 'deepseek', name: 'DeepSeek 官方', type: 'openai-chat', baseUrl: 'https://api.deepseek.com',
    apiKeyEnv: 'DEEPSEEK_API_KEY', baseUrlEnv: 'DEEPSEEK_BASE_URL',
    models: [
      { id: 'deepseek-chat', name: 'DeepSeek Chat' },
      { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
    ],
  },
  {
    id: 'openai', name: 'OpenAI 官方', type: 'openai-responses', baseUrl: 'https://api.openai.com/v1',
    apiKeyEnv: 'OPENAI_API_KEY', models: [],
  },
  {
    id: 'relay', name: 'OpenAI 兼容中转站', type: 'openai-responses', baseUrl: '', needsBaseUrl: true, models: [],
    hint: '填写中转站的地址（和 Codex 的 base_url 写法相同，通常以 /v1 结尾）和 key；协议按中转站支持的选。',
  },
  { id: 'openrouter', name: 'OpenRouter', type: 'openai-chat', baseUrl: 'https://openrouter.ai/api/v1', models: [] },
  { id: 'moonshot', name: 'Moonshot（Kimi）', type: 'openai-chat', baseUrl: 'https://api.moonshot.cn/v1', models: [] },
];

export const PROTOCOLS = ['openai-chat', 'openai-responses'];
export const CLI_TYPES = ['claude-cli', 'grok-cli', 'codex-cli'];
