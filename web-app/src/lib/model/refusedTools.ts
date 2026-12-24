import { i18n } from '@/i18n/react-i18next-compat'
import { memoryOf } from './serverQuirks'

/**
 * Servers that answer, but no request that offers tools: the model has no form
 * for them, or the server was started without. Nothing says so beforehand.
 *
 * What to do about it differs by surface. A chat or a room goes on without its
 * tools; an agent without them would only tell of work it never did.
 */

const TOOLS = String.raw`['"\`]?(tools?|functions?)([ _-](use|usage|calls?|calling))?\b['"\`]?`
const SAYS_SO = [
  // Ollama, DeepSeek, Bedrock.
  new RegExp(String.raw`(does not|doesn't|do not|cannot|can't) (support|use|accept) (the |native )?${TOOLS}`, 'i'),
  // LiteLLM.
  /does not support parameters: \[[^\]]*['"]tools['"]/i,
  // OpenAI, Groq, Google, NVIDIA.
  new RegExp(String.raw`${TOOLS} (is|are|has|have) (currently )?not (been )?(supported|enabled|available|allowed)`, 'i'),
  // OpenAI, of a model that always thinks.
  /function tools with reasoning_effort are not supported/i,
  // OpenRouter.
  /no endpoints found that support tool use/i,
  // vLLM, SGLang, llama.cpp: the flag the server was started without.
  /tool choice requires|--tool-call-parser|requires --jinja/i,
]

/** Whether a request was refused because it offered tools at all. */
export function refusesTools(failure: unknown): boolean {
  const said = failure instanceof Error ? failure.message : String(failure ?? '')
  return SAYS_SO.some((wording) => wording.test(said))
}

/**
 * What an agent says of such a refusal: that the model cannot do this work, and
 * then the server's own words. Any other failure is left as it is.
 */
export function explainRefusedTools(said: string, model: string): string {
  return refusesTools(said) ? `${i18n.t('common:modelNoTools', { model })}\n\n${said}` : said
}

/** The server may have been started anew, with tools, so it is asked again. */
const BELIEVED_FOR_MS = 10 * 60_000

type Server = { baseUrl: string | undefined; modelId: string }
const refusedAt = ({ baseUrl, modelId }: Server) =>
  memoryOf<number>('tools', baseUrl, modelId)

/** Remembers a server that refused tools. True when it is the first time. */
export function noteToolsRefused(server: Server): boolean {
  const at = refusedAt(server)
  const news = at.get() === undefined
  at.set(Date.now())
  return news
}

/** Whether this server refused tools a moment ago. */
export function toolsRefused(server: Server): boolean {
  return Date.now() - (refusedAt(server).get() ?? -Infinity) < BELIEVED_FOR_MS
}
