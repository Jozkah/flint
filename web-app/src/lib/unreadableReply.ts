/**
 * Replies the server could not read itself.
 *
 * A server takes what its model writes apart into text, thinking and tool calls.
 * One bracket missing and it cannot, and then it answers with an error although
 * nothing was wrong with the request: llama.cpp and Ollama with a plain 500,
 * Groq with a 400, Gemini with an ending of its own. The same request comes out
 * right the next time as often as not.
 */

/** Said of what a model wrote and of nothing else, whatever the status. */
const OF_A_REPLY = [
  // llama.cpp, and LM Studio, which runs it.
  /output that does not match the expected|failed to parse input at pos/i,
  // LM Studio, Ollama.
  /failed to parse tool call:|error parsing tool call/i,
  // vLLM and others that read OpenAI's open models.
  /unexpected tokens remaining in message header|unexpected token \d+ while expecting/i,
  // Groq, Cerebras: `failed_generation` holds what the model wrote.
  /failed[_ ]generation|tool_use_failed|failed to (?:call a function|generate tool)|tool call validation failed/i,
  /model (?:generated output that could not be parsed|produced invalid content)/i,
  /undeclared or disallowed (?:function|tool)/i,
  // The codes and endings of oMLX, Gemini and Bedrock.
  /(?:invalid|incomplete|unexpected)_tool_call\b|malformed_(?:function|tool|model|response)/i,
]

/** What one parser or another says, each in its own words. */
const PARSED =
  /\b(?:tool|function|call|arguments?|parameters?|arg_key|json|xml)s?\b|invalid character '/i
const FAULT =
  /\b(?:pars(?:e|ing)|invalid|incomplete|unfinished|unterminated|malformed|mismatched|missing|empty|repeated|(?:un)?expected|ended inside|no tool calls? found|not (?:declared|found))\b/i
/**
 * llama.cpp about the request: what it was sent, not what its model wrote. The
 * template of a model reads the conversation, and a tool's schema is made into
 * a grammar.
 */
const OF_THE_REQUEST =
  /failed to parse (?:messages|tools|request|grammar)\b|tool call arguments as json|\bjinja\b|parser for this template|json schema (?:error|conversion)/i

/** Whether the words of a failure, its code or an ending can only be about a reply. */
export const tellsOfAReply = (said: string): boolean =>
  OF_A_REPLY.some((wording) => wording.test(said))

/**
 * Whether a failure was one of reading the reply. A server that calls it its own
 * fault, or tells it in the middle of the reply, need not say so for certain. A
 * 502 and its like come from what stands before the server.
 */
export function isUnreadableReply(said: string, status: number | null): boolean {
  if (tellsOfAReply(said)) return true
  return (
    (status === null || status === 500) &&
    PARSED.test(said) &&
    FAULT.test(said) &&
    !OF_THE_REQUEST.test(said)
  )
}
