export const anthropicProviderSettings = [
  {
    key: 'api-key',
    title: 'API Key',
    description:
      "The Anthropic API uses API keys for authentication. Visit your [API Keys](https://console.anthropic.com/settings/keys) page to retrieve the API key you'll use in your requests.",
    controller_type: 'input',
    controller_props: {
      placeholder: 'Insert API Key',
      value: '',
      type: 'password',
      input_actions: ['unobscure', 'copy'],
    },
  },
  {
    key: 'base-url',
    title: 'Base URL',
    description:
      'The base endpoint to use. See the [Anthropic API documentation](https://docs.anthropic.com/en/api/getting-started) for more information.',
    controller_type: 'input',
    controller_props: {
      placeholder: 'https://api.anthropic.com/v1',
      value: 'https://api.anthropic.com/v1',
    },
  },
]

export const openAIProviderSettings = [
  {
    key: 'api-key',
    title: 'API Key',
    description:
      "The OpenAI API uses API keys for authentication. Visit your [API Keys](https://platform.openai.com/account/api-keys) page to retrieve the API key you'll use in your requests.",
    controller_type: 'input',
    controller_props: {
      placeholder: 'Insert API Key',
      value: '',
      type: 'password',
      input_actions: ['unobscure', 'copy'],
    },
  },
  {
    key: 'base-url',
    title: 'Base URL',
    description:
      'The base endpoint to use. See the [OpenAI API documentation](https://platform.openai.com/docs/api-reference/chat/create) for more information.',
    controller_type: 'input',
    controller_props: {
      placeholder: 'https://api.openai.com/v1',
      value: 'https://api.openai.com/v1',
    },
  },
]
/**
 * Example Azure endpoint, shown only as input placeholder text. Never use it as
 * a value: `your-resource-name` is a resource name anyone can register.
 */
export const AZURE_BASE_URL_PLACEHOLDER =
  'https://YOUR-RESOURCE-NAME.openai.azure.com/openai/v1'

export const predefinedProviders = [
  {
    active: false,
    api_key: '',
    base_url: 'https://api.openai.com/v1',
    explore_models_url: 'https://platform.openai.com/docs/models',
    provider: 'openai',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The OpenAI API uses API keys for authentication. Visit your [API Keys](https://platform.openai.com/account/api-keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    // Azure endpoints are per resource, so there is no usable default: an
    // example URL here would receive requests (and the key) before the user
    // sets their own endpoint.
    base_url: '',
    explore_models_url: 'https://oai.azure.com/deployments',
    provider: 'azure',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          'The Azure OpenAI API uses API keys for authentication. Visit your [Azure OpenAI Studio](https://oai.azure.com/) to retrieve the API key from your resource.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
      {
        key: 'base-url',
        title: 'Base URL',
        description:
          `Your Azure OpenAI resource endpoint, e.g. ${AZURE_BASE_URL_PLACEHOLDER}`,
        controller_type: 'input',
        controller_props: {
          placeholder: AZURE_BASE_URL_PLACEHOLDER,
          value: '',
        },
      },
      {
        key: 'api-version',
        title: 'API version',
        description:
          'Only for a deployments-style endpoint (/openai/deployments/<name>) whose URL has no ?api-version=. The /openai/v1 endpoint needs none.',
        controller_type: 'input',
        controller_props: {
          placeholder: '2024-10-21',
          value: '',
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    // The region is part of the host. Requests are signed (SigV4) by the
    // backend from AWS credentials kept in the OS keyring.
    base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com',
    explore_models_url: 'https://console.aws.amazon.com/bedrock/home#/models',
    provider: 'bedrock',
    settings: [
      {
        key: 'base-url',
        title: 'Endpoint',
        description:
          'The Bedrock runtime endpoint for your region, e.g. https://bedrock-runtime.eu-west-1.amazonaws.com',
        controller_type: 'input',
        controller_props: {
          placeholder: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          value: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.anthropic.com/v1',
    provider: 'anthropic',
    api_type: 'anthropic',
    explore_models_url:
      'https://docs.anthropic.com/en/docs/about-claude/models',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Anthropic API uses API keys for authentication. Visit your [API Keys](https://console.anthropic.com/settings/keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
    custom_header: [
      {
        header: 'anthropic-version',
        value: '2023-06-01'
      },
      {
        header: 'anthropic-dangerous-direct-browser-access',
        value: 'true'
      }
    ]
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://openrouter.ai/api/v1',
    explore_models_url: 'https://openrouter.ai/models',
    provider: 'openrouter',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The OpenRouter API uses API keys for authentication. Visit your [API Keys](https://openrouter.ai/settings/keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [
      // Two names OpenRouter keeps alive itself: whatever is free now, and the
      // newest free GLM. A single free model is gone within months.
      {
        id: 'openrouter/free',
        name: 'Free Models Router',
        version: '1.0',
        description: '',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: '~z-ai/glm-latest:free',
        name: 'GLM Latest (free)',
        version: '1.0',
        description: '',
        capabilities: ['completion', 'tools'],
      },
    ],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.mistral.ai/v1',
    explore_models_url:
      'https://docs.mistral.ai/getting-started/models/models_overview/',
    provider: 'mistral',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Mistral API uses API keys for authentication. Visit your [API Keys](https://console.mistral.ai/api-keys/) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.groq.com/openai/v1',
    explore_models_url: 'https://console.groq.com/docs/models',
    provider: 'groq',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Groq API uses API keys for authentication. Visit your [API Keys](https://console.groq.com/keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.x.ai/v1',
    explore_models_url: 'https://docs.x.ai/overview',
    provider: 'xai',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The xAI API uses API keys for authentication. Visit your [API Keys](https://console.x.ai/) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    // The native Gemini API: the factory talks to it directly (thought
    // signatures need it), so the stored URL says so.
    base_url: 'https://generativelanguage.googleapis.com/v1beta',
    explore_models_url: 'https://ai.google.dev/gemini-api/docs/models/gemini',
    provider: 'gemini',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Google API uses API keys for authentication. Visit your [API Keys](https://aistudio.google.com/apikey) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.minimax.io/v1',
    explore_models_url: 'https://platform.minimax.io/docs/api-reference/text-openai-api',
    provider: 'minimax',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The MiniMax API uses API keys for authentication. Visit your [API Keys](https://platform.minimax.io/user-center/basic-information/interface-key) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [
      {
        id: 'MiniMax-M3.1-Flash',
        name: 'MiniMax-M3.1-Flash',
        version: '1.0',
        description: 'Fast M3-series model with image input. 1M context window.',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: 'MiniMax-M3',
        name: 'MiniMax-M3',
        version: '1.0',
        description: 'Latest flagship model for agents, coding and long documents, with image input. 1M context window.',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: 'MiniMax-M2.7',
        name: 'MiniMax-M2.7',
        version: '1.0',
        description: 'Flagship model with enhanced reasoning and coding. 204K context window.',
        capabilities: ['completion', 'tools'],
      },
      {
        id: 'MiniMax-M2.7-highspeed',
        name: 'MiniMax-M2.7-highspeed',
        version: '1.0',
        description: 'High-speed version of M2.7 for low-latency scenarios.',
        capabilities: ['completion', 'tools'],
      },
    ],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://router.huggingface.co/v1',
    explore_models_url:
      'https://huggingface.co/models?pipeline_tag=text-generation&inference_provider=all',
    provider: 'huggingface',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Hugging Face API uses tokens for authentication. Visit your [Access Tokens](https://huggingface.co/settings/tokens) page to retrieve the token you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Token',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [
      {
        id: 'zai-org/GLM-5.3-Flash',
        name: 'GLM-5.3-Flash',
        version: '1.0',
        description: 'Fast open model with tools and image input. 1M context window.',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: 'moonshotai/Kimi-K3.1-Pro',
        name: 'Kimi-K3.1-Pro',
        version: '1.0',
        description: 'Large Moonshot model for agents and coding, with image input. 1M context window.',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: 'deepseek-ai/DeepSeek-V4.1-Flash-1214',
        name: 'DeepSeek-V4.1-Flash-1214',
        version: '1.0',
        description: 'Fast DeepSeek model with tools and image input. 1M context window.',
        capabilities: ['completion', 'tools', 'vision'],
      },
      {
        id: 'openai/gpt-oss-120b',
        name: 'gpt-oss-120b',
        version: '1.0',
        description: 'Open-weight OpenAI model with tools. 128K context window.',
        capabilities: ['completion', 'tools'],
      },
    ],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://integrate.api.nvidia.com/v1',
    explore_models_url: 'https://build.nvidia.com/models',
    provider: 'nvidia',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The NVIDIA NIM API uses API keys for authentication. Visit [NVIDIA NGC API Keys](https://org.ngc.nvidia.com/setup/api-keys) to create an API key for your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.deepseek.com',
    explore_models_url: 'https://api-docs.deepseek.com/',
    provider: 'deepseek',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The DeepSeek API uses API keys for authentication. Visit your [API Keys](https://platform.deepseek.com/api_keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.moonshot.ai/v1',
    explore_models_url: 'https://platform.kimi.ai/docs/models',
    provider: 'moonshot',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Moonshot AI API uses API keys for authentication. Visit your [API Keys](https://platform.kimi.ai/console/api-keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.cohere.ai/compatibility/v1',
    explore_models_url: 'https://docs.cohere.com/docs/models',
    provider: 'cohere',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Cohere API uses API keys for authentication. Visit your [API Keys](https://dashboard.cohere.com/api-keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.perplexity.ai',
    explore_models_url: 'https://docs.perplexity.ai/getting-started/models',
    provider: 'perplexity',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Perplexity API uses API keys for authentication. Visit your [API Keys](https://www.perplexity.ai/settings/api) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.together.ai/v1',
    explore_models_url: 'https://docs.together.ai/docs/serverless/models',
    provider: 'together',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Together AI API uses API keys for authentication. Visit your [API Keys](https://api.together.ai/settings/projects/~current/api-keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.fireworks.ai/inference/v1',
    explore_models_url: 'https://app.fireworks.ai/models',
    provider: 'fireworks',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Fireworks API uses API keys for authentication. Visit your [API Keys](https://app.fireworks.ai/settings/users/api-keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.cerebras.ai/v1',
    explore_models_url: 'https://inference-docs.cerebras.ai/models/overview',
    provider: 'cerebras',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Cerebras API uses API keys for authentication. Visit your [API Keys](https://cloud.cerebras.ai) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.sambanova.ai/v1',
    explore_models_url: 'https://docs.sambanova.ai/docs/en/models/sambacloud-models',
    provider: 'sambanova',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The SambaNova API uses API keys for authentication. Visit your [API Keys](https://cloud.sambanova.ai/apis) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.z.ai/api/paas/v4',
    explore_models_url: 'https://docs.z.ai/guides/overview/overview',
    provider: 'zai',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Z.ai API uses API keys for authentication. Visit your [API Keys](https://z.ai/manage-apikey/apikey-list) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    explore_models_url: 'https://www.alibabacloud.com/help/en/model-studio/models',
    provider: 'qwen',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Alibaba Cloud Model Studio API uses API keys for authentication. Visit your [API Keys](https://www.alibabacloud.com/help/en/model-studio/get-api-key) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
      {
        key: 'base-url',
        title: 'Base URL',
        description:
          'Your Model Studio endpoint. A key only works in the region it was created in: use https://dashscope-intl.aliyuncs.com/compatible-mode/v1 for Singapore or https://dashscope.aliyuncs.com/compatible-mode/v1 for mainland China.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
          value: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://api.poe.com/v1',
    explore_models_url: 'https://poe.com/explore',
    provider: 'poe',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Poe API uses API keys for authentication. Visit your [API Keys](https://poe.com/api/keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://ollama.com/v1',
    explore_models_url: 'https://ollama.com/search?c=cloud',
    provider: 'ollama-cloud',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          "The Ollama Cloud API uses API keys for authentication. Visit your [API Keys](https://ollama.com/settings/keys) page to retrieve the API key you'll use in your requests.",
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://localhost:17434/v1',
    explore_models_url: 'https://hub.docker.com/catalogs/models',
    provider: 'llmman',
    settings: [
      {
        key: 'base-url',
        title: 'Base URL',
        description:
          'The base endpoint to use. llmman serves an OpenAI-compatible API on port 17434 by default; change this if you started it with a different LLMMAN_HOST.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'http://localhost:17434/v1',
          value: 'http://localhost:17434/v1',
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://localhost:11434/v1',
    explore_models_url: 'https://ollama.com/library',
    provider: 'ollama',
    settings: [
      {
        key: 'base-url',
        title: 'Base URL',
        description:
          'The base endpoint to use. A local Ollama serves an OpenAI-compatible API on port 11434 by default and needs no API key; point this at another host if Ollama runs elsewhere.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'http://localhost:11434/v1',
          value: 'http://localhost:11434/v1',
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://localhost:4000/v1',
    explore_models_url: 'https://docs.litellm.ai/docs/proxy/quick_start',
    provider: 'litellm',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          'A LiteLLM virtual key or the master key authenticates requests. Leave it empty if your proxy runs without authentication. See [Virtual Keys](https://docs.litellm.ai/docs/proxy/virtual_keys) for details.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key (optional)',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'https://router.requesty.ai/v1',
    explore_models_url: 'https://docs.requesty.ai',
    provider: 'requesty',
    settings: [
      {
        key: 'api-key',
        title: 'API Key',
        description:
          'Requesty authenticates requests with an API key. Create one in the [Requesty dashboard](https://app.requesty.ai) and paste it here. One key reaches chat, image and other models from many vendors.',
        controller_type: 'input',
        controller_props: {
          placeholder: 'Insert API Key',
          value: '',
          type: 'password',
          input_actions: ['unobscure', 'copy'],
        },
      },
    ],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://127.0.0.1:17642/claude-cli/v1',
    explore_models_url: 'https://claude.ai',
    provider: 'claude-cli',
    settings: [],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://127.0.0.1:17642/codex-cli/v1',
    explore_models_url: 'https://chatgpt.com/codex',
    provider: 'codex-cli',
    settings: [],
    models: [],
  },
  {
    active: false,
    api_key: '',
    base_url: 'http://127.0.0.1:17642/gemini-cli/v1',
    explore_models_url: 'https://gemini.google.com',
    provider: 'gemini-cli',
    settings: [],
    models: [],
  },
]
