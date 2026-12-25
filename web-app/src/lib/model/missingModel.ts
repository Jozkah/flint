import { i18n } from '@/i18n/react-i18next-compat'

/**
 * A model its service does not have: shut down, renamed, never there, or not
 * for this key. What the services say of it is meant for developers, and some
 * say no more than "model: claude-3-5-haiku-latest".
 */

/** "model", and its name if that comes next: a word that is not only letters. */
const MODEL = String.raw`\bmodel:? (?:(?=\S*[^\sa-z])\S+ )?`
const SAYS_SO = [
  // OpenAI, Groq, xAI, Qwen, vLLM; DeepSeek.
  new RegExp(String.raw`${MODEL}(?:does not|doesn.t|not) exist`, 'i'),
  // OpenAI, Groq, Google, Cohere.
  new RegExp(
    String.raw`${MODEL}(?:has been|was|is) (?:deprecated|decommissioned|removed|retired|discontinued|shut ?down|no longer (?:available|supported))`,
    'i'
  ),
  // NVIDIA, Amazon.
  /reached (?:its|the) end of (?:its )?life/i,
  // Claude, Ollama, Fireworks; Google; Kimi; NVIDIA.
  new RegExp(String.raw`${MODEL}(?:was |is )?not found`, 'i'),
  /\bmodels\/\S+ is not found|not found the model|function \S+: not found for account/i,
  /^model: \S+\s*$/im,
  // OpenRouter. Its other endpoints that are not found are for a wish of the request.
  /no endpoints found for|is not a valid model id/i,
  // Mistral, Perplexity, LiteLLM, LM Studio, Z.ai, MiniMax.
  /\b(?:invalid|unknown) model\b(?! (?:output|response|parameter|setting))/i,
  // Together; Hugging Face; Codex.
  /unable to access model|requested model (?:\S+ )?is not supported|model is not supported when using/i,
  // Amazon; Azure.
  /model identifier is invalid|on-demand throughput isn.t supported|deployment for this resource does not exist/i,
]

/** Whether a service refused a request because it does not have the model. */
export const isMissingModel = (said: string): boolean =>
  SAYS_SO.some((wording) => wording.test(said))

/**
 * Such a refusal with what can be done about it first, and then the service's
 * own words. Any other failure is left as it is.
 */
export const explainMissingModel = (said: string, model: string): string =>
  isMissingModel(said) ? `${i18n.t('model-errors:modelNotOffered', { model })}\n\n${said}` : said
