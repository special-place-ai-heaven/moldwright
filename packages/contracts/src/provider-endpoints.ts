export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'
export const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models'
export const GOOGLE_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models'
export const ANTHROPIC_MODELS_URL = 'https://api.anthropic.com/v1/models'

export const PROVIDER_API_KEY_URLS = {
    anthropic: 'https://console.anthropic.com/settings/keys',
    openai: 'https://platform.openai.com/api-keys',
    google: 'https://aistudio.google.com/apikey',
    openrouter: 'https://openrouter.ai/keys',
    opencode: 'https://opencode.ai/auth',
} as const

export const CUSTOM_PRESETS = [
    { id: 'ollama', label: 'Ollama', baseUrl: 'http://localhost:11434/v1', keyRequired: false, local: true },
    { id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://localhost:1234/v1', keyRequired: false, local: true },
    { id: 'vllm', label: 'vLLM', baseUrl: 'http://localhost:8000/v1', keyRequired: false, local: true },
    { id: 'litellm', label: 'LiteLLM', baseUrl: 'http://localhost:4000/v1', keyRequired: true, local: true },
    { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', keyRequired: true, local: false },
    { id: 'together', label: 'Together', baseUrl: 'https://api.together.xyz/v1', keyRequired: true, local: false },
    { id: 'mistral', label: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', keyRequired: true, local: false },
    { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', keyRequired: true, local: false },
] as const
export type CustomPreset = (typeof CUSTOM_PRESETS)[number]

export const CLAUDE_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
export const CLAUDE_OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
export const CLAUDE_OAUTH_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize'
export const CLAUDE_OAUTH_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback'
export const CLAUDE_OAUTH_SCOPE = 'org:create_api_key user:profile user:inference'

export const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token'
export const CODEX_OAUTH_DEVICE_CODE_URL = 'https://auth.openai.com/api/accounts/deviceauth/usercode'
export const CODEX_OAUTH_DEVICE_POLL_URL = 'https://auth.openai.com/api/accounts/deviceauth/token'
export const CODEX_OAUTH_VERIFICATION_URL = 'https://auth.openai.com/codex/device'
export const CODEX_OAUTH_REDIRECT_URI = 'https://auth.openai.com/deviceauth/callback'
