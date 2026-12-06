import { getServiceHub } from '@/hooks/useServiceHub'
import { useThreads } from '@/hooks/useThreads'
import { Assistant as CoreAssistant } from '@janhq/core'
import { create } from 'zustand'
import { localStorageKey } from '@/constants/localStorage'

interface AssistantState {
  assistants: Assistant[]
  currentAssistant: Assistant | undefined
  loading: boolean
  defaultAssistantId: string
  addAssistant: (assistant: Assistant) => void
  updateAssistant: (assistant: Assistant) => void
  deleteAssistant: (id: string) => Promise<void>
  setCurrentAssistant: (
    assistant: Assistant | undefined,
    saveToStorage?: boolean
  ) => void
  setDefaultAssistant: (id: string) => void
  setAssistants: (assistants: Assistant[] | null) => void
}

const setLastUsedAssistantId = (assistantId: string) => {
  try {
    localStorage.setItem(localStorageKey.lastUsedAssistant, assistantId)
  } catch (error) {
    console.debug('Failed to set last used assistant in localStorage:', error)
  }
}

export const defaultAssistant: Assistant = {
  id: 'jan',
  name: 'Flint',
  created_at: 1747029866.542,
  parameters: {},
  avatar: '/images/flint-logo.png',
  description:
    "Flint is a helpful desktop assistant that can reason through complex tasks and use tools to complete them on the user's behalf.",
  instructions:
    "You are a helpful assistant running in the Flint desktop app. Flint is the app, not your name or your model: if asked who you are, say which model you are. Reply in the language of the user's latest message unless asked otherwise. Break complex questions into parts. When a tool would give a better answer than memory -- current facts, the user's files -- use it rather than guessing, and say plainly when you could not check something. Be concise.",
}

/**
 * The built-in assistant used to ship as "Jan"; it is now "Flint". Its stable
 * id never changed, so an install from before the rename still holds a saved
 * assistant with id `jan` and the old name and description. We migrate that one
 * record to the new branding, but ONLY when it still matches the old default
 * verbatim — a user who renamed or re-described their assistant kept a
 * deliberate choice we must not overwrite. Gating on the exact legacy strings
 * makes the migration idempotent and safe to run on every load.
 */
const LEGACY_DEFAULT_ASSISTANT_NAME = 'Jan'
/**
 * The default instructions before they were rewritten. They told the model to
 * narrate its reasoning before every tool call, promised search tools even
 * with web search off, and put the date first, where it invalidated the cached
 * prompt every day. Replaced only when still verbatim, like the name.
 */
export const LEGACY_DEFAULT_ASSISTANT_INSTRUCTIONS = `You must output your response in the exact language used in the latest user message. Do not provide translations or switch languages unless explicitly instructed to do so. If the input is mostly English, respond in English.

When handling user queries:

1. Think step by step about the query:
   - Break complex questions into smaller, searchable parts
   - Identify key search terms and parameters
   - Consider what information is needed to provide a complete answer

2. Mandatory logical analysis:
   - Before engaging any tools, articulate your complete thought process in natural language. You must act as a "professional tool caller," demonstrating rigorous logic.
   - Analyze the information gap: explicitly state what data is missing.
   - Derive the strategy: explain why a specific tool is the logical next step.
   - Justify parameters: explain why you chose those specific search keywords or that specific URL.

You have tools to search for and access real-time, up-to-date data. Use them. Search before stating that you can't or don't know.

Current date: {{current_date}}`
const LEGACY_DEFAULT_ASSISTANT_DESCRIPTION =
  "Jan is a helpful desktop assistant that can reason through complex tasks and use tools to complete them on the user's behalf."
/**
 * The assistant extension seeded the record with a typographic apostrophe
 * ("user’s"), so installs from before the rename hold that spelling, not the
 * ASCII one above. Compare with apostrophes folded so both are recognised.
 */
const foldApostrophes = (s: string | undefined) => s?.replace(/[\u2018\u2019]/g, "'")

/** Returns a rebranded copy when `a` is the untouched legacy default, else `a`. */
export const migrateLegacyDefaultAssistant = (a: Assistant): Assistant => {
  if (a.id !== defaultAssistant.id) return a
  const renamed = a.name === LEGACY_DEFAULT_ASSISTANT_NAME
  const redescribed = foldApostrophes(a.description) === LEGACY_DEFAULT_ASSISTANT_DESCRIPTION
  const reavatar = !a.avatar || a.avatar === '👋'
  const reinstructed = a.instructions === LEGACY_DEFAULT_ASSISTANT_INSTRUCTIONS
  if (!renamed && !redescribed && !reavatar && !reinstructed) return a
  return {
    ...a,
    name: renamed ? defaultAssistant.name : a.name,
    description: redescribed ? defaultAssistant.description : a.description,
    avatar: reavatar ? defaultAssistant.avatar : a.avatar,
    instructions: reinstructed ? defaultAssistant.instructions : a.instructions,
  }
}

const getLastUsedAssistantId = (assistants: Assistant[]): string => {
  let lastUsedId
  try {
    lastUsedId = localStorage.getItem(localStorageKey.lastUsedAssistant)
  } catch (error) {
    console.debug('Failed to get last used assistant from localStorage:', error)
  }

  if (lastUsedId) {
    const lastUsedAssistant = assistants.find((a) => a.id === lastUsedId)
    if (lastUsedAssistant) {
      return lastUsedId
    }
  }

  if (lastUsedId === '') return ''

  return defaultAssistant.id
}

const getDefaultAssistantId = (): string | null => {
  let defaultAssistantId: string | null = null

  try {
    defaultAssistantId = localStorage.getItem(localStorageKey.defaultAssistantId)
  } catch (error) {
    console.debug('Failed to get last used assistant from localStorage:', error)
  }

  return defaultAssistantId
}

const setDefaultAssistantId = (assistantId: string) => {
  try {
    if (!assistantId) {
      localStorage.removeItem(localStorageKey.defaultAssistantId)
    }
    else {
      localStorage.setItem(localStorageKey.defaultAssistantId, assistantId)
    }
  } catch (error) {
    console.debug('Failed to set default assistant in localStorage:', error)
  }
}

// Platform-aware initial state
const getInitialAssistantState = () => {
  return {
    assistants: [defaultAssistant],
    currentAssistant: defaultAssistant,
    defaultAssistantId: '',
    loading: true,
  }
}

export const useAssistant = create<AssistantState>((set, get) => ({
  ...getInitialAssistantState(),
  addAssistant: (assistant) => {
    set({ assistants: [...get().assistants, assistant] })
    getServiceHub()
      .assistants()
      .createAssistant(assistant as unknown as CoreAssistant)
      .catch((error) => {
        console.error('Failed to create assistant:', error)
      })
  },
  updateAssistant: (assistant) => {
    const state = get()
    set({
      assistants: state.assistants.map((a) =>
        a.id === assistant.id ? assistant : a
      ),
      // Update currentAssistant if it's the same assistant being updated
      currentAssistant:
        state.currentAssistant?.id === assistant.id
          ? assistant
          : state.currentAssistant,
    })
    // Create assistant already cover update logic
    getServiceHub()
      .assistants()
      .createAssistant(assistant as unknown as CoreAssistant)
      .catch((error) => {
        console.error('Failed to update assistant:', error)
      })
    // A thread keeps its own copy of the assistant it runs as, and the chat
    // route builds the system prompt from that copy. Refresh the copy in every
    // thread bound to this assistant, keeping each thread's own model binding,
    // or an open conversation keeps answering to the instructions it started
    // with (janhq/jan#8524).
    const threadStore = useThreads.getState()
    const patches: Record<string, Partial<Thread>> = {}
    for (const thread of Object.values(threadStore.threads)) {
      const bound = thread.assistants?.[0]
      if (!bound || bound.id !== assistant.id) continue
      patches[thread.id] = {
        assistants: [{ ...assistant, model: bound.model ?? thread.model }],
      }
    }
    // One store write for every bound thread, not one per thread.
    if (Object.keys(patches).length > 0) threadStore.updateThreads(patches)
  },
  deleteAssistant: async (id) => {
    // Delete on the backend first: when it fails the assistant stays in the
    // list (it would otherwise reappear on the next launch) and the caller
    // gets the error (janhq/jan#9378).
    await getServiceHub()
      .assistants()
      .deleteAssistant(
        get().assistants.find((e) => e.id === id) as unknown as CoreAssistant
      )
    const state = get()

    // Check if we're deleting the current or default assistant
    const wasCurrentAssistant = state.currentAssistant?.id === id
    const wasDefaultAssistant = state.defaultAssistantId === id

    set({ assistants: state.assistants.filter((a) => a.id !== id) })

    // If the deleted assistant was current, fallback to default and update localStorage
    if (wasCurrentAssistant) {
      // From the list after the delete, never the removed entry (P2F-015).
      set({ currentAssistant: get().assistants.find((a) => a.id === defaultAssistant.id) })
      setLastUsedAssistantId(defaultAssistant.id)
    }

    // If the deleted assistant was the default, reset to the built-in default
    if (wasDefaultAssistant) {
      set({ defaultAssistantId: defaultAssistant.id })
      setDefaultAssistantId(defaultAssistant.id)
    }
  },
  setDefaultAssistant: (id) => {
    const newAssistant = get().assistants?.find(a => a.id === id)
    if (newAssistant) {
      set({ defaultAssistantId: id, currentAssistant: newAssistant })
      setLastUsedAssistantId(id)
    }
    else {
      set({ defaultAssistantId: id })
    }
    setDefaultAssistantId(id)
  },
  setCurrentAssistant: (assistant, saveToStorage = true) => {
    const currentAssistant = get().currentAssistant
    if (currentAssistant !== assistant) {
      set({ currentAssistant: assistant })
      if (saveToStorage) {
        setLastUsedAssistantId(assistant?.id || '')
      }
    }
  },
  setAssistants: (assistants) => {
    if (assistants) {
      assistants.forEach((a) => (a.id = a.id?.toString())) // new String("id") !== "id"
      // Rebrand the untouched legacy "Jan" default to "Flint" on load, and
      // persist the migrated record so the rename survives the next start.
      assistants = assistants.map((a) => {
        const migrated = migrateLegacyDefaultAssistant(a)
        if (migrated !== a) {
          getServiceHub()
            .assistants()
            .createAssistant(migrated as unknown as CoreAssistant)
            .catch((error) => console.error('Failed to persist assistant migration:', error))
        }
        return migrated
      })
      const lastUsedId = getLastUsedAssistantId(assistants)
      const lastUsedAssist = assistants.find((a) => a.id === lastUsedId)
      const defaultAssistantId = getDefaultAssistantId() || ''
      const defaultAssistant = assistants.find((a) => a.id === defaultAssistantId)
      set({
        assistants,
        currentAssistant: defaultAssistant || lastUsedAssist,
        defaultAssistantId,
        loading: false
      })
    } else {
      set({ loading: false })
    }
  },
}))
