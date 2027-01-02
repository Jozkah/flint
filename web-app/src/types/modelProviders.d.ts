/**
 * The controller props for settings
 */
type ControllerProps = {
  value?: string | boolean | number
  placeholder?: string
  type?: string
  options?: Array<{ value: number | string; name: string }>
  input_actions?: string[]
  recommended?: string
  min?: number
  max?: number
  step?: number
}

/**
 * The setting item for a provider
 */
type ProviderSetting = {
  key: string
  title: string
  description: string
  controller_type: 'input' | 'checkbox' | 'dropdown' | 'slider' | string
  controller_props: ControllerProps
}

/**
 * A chat-template kwarg the model's embedded jinja template accepts,
 * detected from the GGUF (e.g. `preserve_thinking`).
 */
type TemplateKwarg = {
  name: string
  type: 'boolean' | 'number' | 'string'
  default: boolean | number | string
}

/**
 * An external agent Flint drives over the Agent Client Protocol in place of a
 * model (provider `acp`). See lib/acp/acpAgents.ts.
 */
type AcpModelChoice = { value: string; name: string }

type AcpAgentSpec = {
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
  /** Folder the agent works in. Missing = a folder under Flint's data folder. */
  cwd?: string
  /** Give the agent Flint's own tools (Studio image generation) over MCP. */
  flintTools?: boolean
  /** The model the agent should use, by the id it lists. Missing = its own. */
  model?: string
  /** The models the agent listed when last tested, for the model field. */
  availableModels?: AcpModelChoice[]
  /** What the agent last reported about its session, for the picker label. */
  reportedName?: string
  reportedModel?: string
  reportedEffort?: string
}

/**
 * The model object structure
 */
type Model = {
  id: string
  model?: string
  name?: string
  displayName?: string
  version?: number | string
  description?: string
  format?: string
  capabilities?: string[]
  /** Chat-template kwargs the model's template accepts (llamacpp only). */
  template_kwargs?: TemplateKwarg[]
  settings?: Record<string, ProviderSetting>
  /** Whether this model is an embedding model (e.g., BERT-based) */
  embedding?: boolean
  /** Whether this model was imported from a user-supplied local file
   *  (path lives outside the provider's managed models directory). */
  imported?: boolean
  /** USD per million input tokens, set by the user. Unset = look up / free. */
  inputCostPerMillion?: number
  /** USD per million output tokens, set by the user. */
  outputCostPerMillion?: number
  /** USD per million cached (cache-read) input tokens. Unset = the input price. */
  cachedInputCostPerMillion?: number
  /** USD per million cache-write input tokens. Unset = the input price. */
  cacheWriteCostPerMillion?: number
  /**
   * Tokens the model can hold in one request. Set in Edit Model (typed by the
   * user or filled from models.dev); Chat, Cowork and Rooms read it from the
   * model in use, ahead of an assistant's own Max Context Tokens.
   */
  contextWindow?: number
  /** Most tokens the model may write in one reply; read like `contextWindow`. */
  maxOutputTokens?: number
  /**
   * Which OpenAI-style API the model is called through. Missing = 'auto': the
   * host decides (OpenAI and Azure: Responses, everything else: Chat
   * Completions). See lib/apiFormat.ts.
   */
  apiFormat?: 'auto' | 'chat' | 'responses'
  /** The API a request proved this model works on, set by the automatic switch. */
  detectedApiFormat?: 'chat' | 'responses'
  /**
   * Reasoning efforts the model accepts, as its provider listed them or as set
   * in Edit Model. Missing = what the model's family is known to take (see
   * lib/modelEffort.ts); an unknown model is sent no effort.
   */
  reasoningEfforts?: Array<'low' | 'medium' | 'high' | 'xhigh'>
  /**
   * The effort sent when a chat has not picked one. Missing = the family's
   * default; 'none' = send nothing, as before.
   */
  defaultEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'none'
  /** The server refused a reasoning parameter; the implicit default stays off. */
  reasoningRejected?: boolean
  /** Set when `contextWindow` / `maxOutputTokens` were filled from models.dev. */
  limitsSource?: 'models.dev'
  /** The user set this model's capabilities; probes must not add to them. */
  _userConfiguredCapabilities?: boolean
  /** 'vision' was added by the mmproj probe, not by the user. */
  _autoDetectedVision?: boolean
  /** Set on the models of the `acp` provider: the agent to launch. */
  acp?: AcpAgentSpec
}

/**
 * The provider object structure
 */
type ProviderApiType = 'openai' | 'anthropic'

type ProviderObject = {
  active: boolean
  provider: string
  explore_models_url?: string
  api_key?: string
  /** Extra keys used after `api_key` when the API returns 401, 403, or 429. */
  api_key_fallbacks?: string[]
  base_url?: string
  settings: ProviderSetting[]
  models: Model[]
  persist?: boolean
  custom_header?: ProviderCustomHeader[] | null
  /** Skip certificate verification for this provider's endpoint only. Off
   * unless the user switched it on (janhq/jan#6792). */
  allow_invalid_certs?: boolean
  /** Wire format of the provider's HTTP API. Missing = 'openai' (default). */
  api_type?: ProviderApiType
  /** Name the user gave the provider; `provider` stays the internal key. */
  displayName?: string
}

/**
 * The model provider type
 */
type ModelProvider = ProviderObject

/**
 * Proxy configuration options
 * @description This type defines the structure of the proxy configuration options.
 */
type ProxyOptions = {
  proxyEnabled: boolean
  proxyUrl: string
  proxyUsername: string
  proxyPassword: string
  proxyIgnoreSSL: boolean
  verifyProxySSL: boolean
  verifyProxyHostSSL: boolean
  verifyPeerSSL: boolean
  verifyHostSSL: boolean
  noProxy: string
}

type ProviderCustomHeader = {
  header: string
  value: string
  /**
   * The value is a credential. It is kept in the OS credential store, never
   * in settings, and is blank here until loaded at startup. janhq/jan#8208.
   */
  secret?: boolean
  /** `false` keeps the header configured but stops sending it. */
  enabled?: boolean
}