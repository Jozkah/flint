/** Flint's own tools, each with as many tokens of text as the real one has, at four characters a token. */
export const OWN_TOOLS: Record<string, number> = {
  read: 422, ls: 163, find: 182, grep: 361, write: 230, edit: 385, bash: 1253,
  request_access: 554, web_search: 307, web_fetch: 388, open_in_browser: 218, open_path: 197,
  clipboard: 157, screenshot: 243, computer: 601, browser: 1839, ocr: 290,
  image_gen: 299, image_edit: 363, image_view: 90, studio_generate_image: 392,
  studio_list_generations: 187, studio_open_in_editor: 124,
  host_action: 328, host_build: 378, host_package: 265, host_powershell: 289, host_query: 518,
  host_ssh: 243, host_wsl: 261, docker: 184, local_http: 199, windows_events: 320, notify_user: 148,
  git: 884, git_clone: 259, git_inspect: 369,
  memory_list: 86, memory_propose: 193, memory_read: 83, memory_write: 167,
  skill_list: 148, skill_read: 267, skill_write: 142, list_plugins: 124,
  list_sessions: 248, read_messages: 135, send_message: 707, stop_session: 245, wait_for_reply: 147,
}

/** Text that brings the definition of such a tool to its size. */
export const textOf = (tokens: number) => 'x'.repeat(tokens * 4 - 60)

/** A request that names so many subjects that the tools for them take 15,000 tokens. */
export const EVERYTHING =
  'Build a small website with a REST API server and a login page. Install the packages you need, ' +
  'write unit tests, add a logo image and a chart on the dashboard, keep notes of what you decide, ' +
  'commit to git as you go, and send me a message when the build is done.'
