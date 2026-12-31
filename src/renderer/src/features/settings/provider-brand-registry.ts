/**
 * 模型提供商官方品牌匹配表：根据提供商 ID、显示名称与端点域名识别受官方矢量标志支持的品牌键。
 * 运行在 renderer；仅包含静态匹配规则与纯函数，不持有外部资源。
 */

/** 受官方矢量标志支持的提供商标识键。 */
export type ProviderBrandKey =
  | 'deepseek'
  | 'google'
  | 'gemini'
  | 'vertexai'
  | 'openai'
  | 'anthropic'
  | 'claude'
  | 'zhipu'
  | 'zai'
  | 'qwen'
  | 'moonshot'
  | 'kimi'
  | 'minimax'
  | 'xai'
  | 'mistral'
  | 'openrouter'
  | 'ollama'
  | 'volcengine'
  | 'azure'
  | 'bedrock'
  | 'cloudflare'
  | 'fireworks'
  | 'githubcopilot'
  | 'groq'
  | 'huggingface'
  | 'meta'
  | 'nvidia'
  | 'together'
  | 'vercel'
  | 'cerebras'
  | 'baseten'
  | 'xiaomi'
  | 'ling'
  | 'opencode'
  | 'typesafe'
  | 'siliconcloud'
  | 'perplexity'
  | 'cohere'
  | 'stepfun'
  | 'baichuan'
  | 'hunyuan'
  | 'spark'
  | 'wenxin'
  | 'yi'
  | 'custom'

/** 提供商视觉品牌识别结果。 */
export interface ProviderBrandMeta {
  readonly key: ProviderBrandKey
  readonly label: string
}

type BrandRuleEntry = readonly [
  pattern: RegExp,
  key: Exclude<ProviderBrandKey, 'custom'>,
  label: string,
]

// 规则按特异性排序：例如 vertex 优先于 google、google 优先于 gemini、zai 优先于 zhipu、kimi 优先于 moonshot。
const PROVIDER_BRAND_RULES: readonly BrandRuleEntry[] = [
  [/deepseek/iu, 'deepseek', 'DeepSeek'],
  [/azure|openai\.azure\.com/iu, 'azure', 'Azure'],
  [/bedrock|amazonaws/iu, 'bedrock', 'AWS Bedrock'],
  [/openrouter/iu, 'openrouter', 'OpenRouter'],
  [/vertex/iu, 'vertexai', 'Google Vertex AI'],
  [/google|googleapis\.com/iu, 'google', 'Google'],
  [/gemini/iu, 'gemini', 'Gemini'],
  [/github[-_\s]?copilot|\bcopilot\b/iu, 'githubcopilot', 'GitHub Copilot'],
  [/anthropic/iu, 'anthropic', 'Anthropic'],
  [/claude/iu, 'claude', 'Claude'],
  [/openai|chatgpt|codex/iu, 'openai', 'OpenAI'],
  [/\bzai\b|zai[-_]|z\.ai/iu, 'zai', 'Z.ai'],
  [/zhipu|智谱|bigmodel\.cn|\bglm\b|glm[-_]/iu, 'zhipu', '智谱'],
  [/qwen|通义|千问|dashscope|aliyuncs|alibaba/iu, 'qwen', '通义千问'],
  [/kimi/iu, 'kimi', 'Kimi'],
  [/moonshot/iu, 'moonshot', 'Moonshot'],
  [/minimax|minimaxi|abab/iu, 'minimax', 'MiniMax'],
  [/\bxai\b|grok|api\.x\.ai/iu, 'xai', 'xAI'],
  [/mistral/iu, 'mistral', 'Mistral'],
  [/ollama|:11434\b/iu, 'ollama', 'Ollama'],
  [/volcengine|volces|火山|豆包|doubao|ark\.cn/iu, 'volcengine', '火山引擎'],
  [/cloudflare/iu, 'cloudflare', 'Cloudflare'],
  [/fireworks/iu, 'fireworks', 'Fireworks'],
  [/\bgroq\b|api\.groq\.com/iu, 'groq', 'Groq'],
  [/huggingface|hf\.co/iu, 'huggingface', 'Hugging Face'],
  [/\bmeta\b|llama\.com/iu, 'meta', 'Meta'],
  [/nvidia|integrate\.api\.nvidia/iu, 'nvidia', 'NVIDIA'],
  [/together/iu, 'together', 'Together'],
  [/vercel/iu, 'vercel', 'Vercel'],
  [/cerebras/iu, 'cerebras', 'Cerebras'],
  [/baseten/iu, 'baseten', 'Baseten'],
  [/xiaomi|mimo/iu, 'xiaomi', '小米'],
  [/ant[-_]?ling/iu, 'ling', 'Ant Ling'],
  [/opencode/iu, 'opencode', 'OpenCode'],
  [/typesafe/iu, 'typesafe', 'TypeSafe'],
  [/siliconcloud|siliconflow|硅基流动/iu, 'siliconcloud', '硅基流动'],
  [/perplexity/iu, 'perplexity', 'Perplexity'],
  [/cohere/iu, 'cohere', 'Cohere'],
  [/stepfun|阶跃/iu, 'stepfun', '阶跃星辰'],
  [/baichuan|百川/iu, 'baichuan', '百川'],
  [/hunyuan|混元|tencent/iu, 'hunyuan', '腾讯混元'],
  [/\bspark\b|xfyun|星火/iu, 'spark', '讯飞星火'],
  [/wenxin|qianfan|baidu|文心/iu, 'wenxin', '百度千帆'],
  [/lingyiwanwu|\byi\b|零一万物/iu, 'yi', '零一万物'],
]

/** 综合提供商 ID、显示名称与自定义端点 URL 识别对应的官方品牌标志元数据。 */
export function resolveProviderBrand(
  providerId: string,
  displayName: string,
  baseURL?: string | null,
): ProviderBrandMeta {
  const combined = `${providerId} ${displayName} ${baseURL ?? ''}`
  for (const [pattern, key, label] of PROVIDER_BRAND_RULES) {
    if (pattern.test(combined)) return { key, label }
  }
  const fallbackLabel = displayName.trim() || providerId.trim() || '自定义提供商'
  return { key: 'custom', label: fallbackLabel }
}
