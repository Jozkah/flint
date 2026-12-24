/* eslint-disable @typescript-eslint/no-explicit-any */
import { createFileRoute, useSearch } from '@tanstack/react-router'
import { ChatPaneDropZone } from '@/components/ChatPaneDropZone'
import ChatInput from '@/containers/ChatInput'
import HeaderPage from '@/containers/HeaderPage'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { useTools } from '@/hooks/useTools'
import { usePrompt } from '@/hooks/usePrompt'

import { useModelProvider } from '@/hooks/useModelProvider'
import SetupScreen from '@/containers/SetupScreen'
import { route } from '@/constants/routes'
import { hasUsableProvider, isSetupCompleted } from '@/lib/providerReadiness'
import { useBedrockCredentials } from '@/hooks/useBedrockCredentials'
import { FlintMark } from '@/components/shell/FlintMark'
import { useMediaQuery } from '@/hooks/useMediaQuery'

/** Below Tailwind's `sm`: the page header has room for one button. */
const PHONE_QUERY = '(max-width: 639px)'

import { parseThreadModel, type ThreadModel } from '@/lib/parseThreadModel'

type SearchParams = {
  threadModel?: ThreadModel
}
import { useEffect, useState } from 'react'
import { useThreads } from '@/hooks/useThreads'
import DropdownModelProvider from '@/containers/DropdownModelProvider'
import { PageHeaderRow } from '@/containers/PageHeaderRow'
import { NewTemporaryChatButton } from '@/containers/NewTemporaryChatButton'
import {
  GettingStartedCard,
  ResumeRecentLink,
} from '@/containers/GettingStartedCard'

export const Route = createFileRoute(route.home)({
  component: Index,
  validateSearch: (search: Record<string, unknown>): SearchParams => {
    const result: SearchParams = {
      threadModel: parseThreadModel(search.threadModel),
    }

    return result
  },
})

/** Starter prompts: a click fills the composer, it never sends. */
const SUGGESTIONS = ['explain', 'summarise', 'draft', 'compare'] as const

function Index() {
  const { t } = useTranslation()
  const { providers } = useModelProvider()
  const search = useSearch({ from: route.home as any })
  const threadModel = search.threadModel
  const setCurrentThreadId = useThreads((s) => s.setCurrentThreadId)
  useTools()

  useBedrockCredentials((state) => state.saved)
  const hasValidProviders = hasUsableProvider(providers)
  const [setupDone, setSetupDone] = useState(() => isSetupCompleted())
  const isPhone = useMediaQuery(PHONE_QUERY)

  useEffect(() => {
    setCurrentThreadId(undefined)
  }, [setCurrentThreadId])

  // Setup shows until the user finishes it. Finishing without a model is
  // allowed; the home page's getting-started card then points at adding one.
  if (!hasValidProviders && !setupDone) {
    return <SetupScreen onFinished={() => setSetupDone(true)} />
  }

  const fillComposer = (text: string) => {
    usePrompt.getState().setPrompt(text)
    const input = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="chat-input"]'
    )
    input?.focus()
  }

  return (
    <ChatPaneDropZone className="flex h-full min-h-0 flex-col px-1 pt-3.5 pb-4">
      <HeaderPage>
        <PageHeaderRow>
          <div className="flex-1" />
          {/* A new chat with no model chosen starts from the last-used model,
              or the first local one on a first run (janhq/jan#7703). The
              composer's own picker, which used to ask for this, is not
              rendered, so without it nothing was ever selected. */}
          {/* On a phone the model sits on the frame's header row instead. */}
          <NewTemporaryChatButton />
        </PageHeaderRow>
      </HeaderPage>
      {/* No frame: the greeting sits on the page itself, with the composer
          pinned under it, so the empty state reads calm and open. */}
      <div className="relative flex min-h-0 flex-1 flex-col motion-safe:animate-rise-in">
        {isPhone && (
          <div className="flex shrink-0 justify-end px-3 pb-1">
            <div className="min-w-0 shrink">
              <DropdownModelProvider
                model={threadModel}
                useLastUsedModel={!threadModel}
              />
            </div>
          </div>
        )}
        <div className="flex min-h-0 flex-1 flex-col items-center overflow-x-hidden overflow-y-auto px-[18px] py-8 [scrollbar-width:thin] max-[431px]:py-4">
          {/* Centred when it fits, top-aligned (and scrolling) when not. */}
          <div className="my-auto flex w-full max-w-[720px] flex-col gap-6 max-[431px]:gap-4">
            <div className="flex flex-col items-center gap-4 text-center">
              <FlintMark className="size-10 motion-safe:animate-rise-in max-[431px]:size-8" />
              <h1 className="text-[length:calc(var(--ui-font-base)*1.875)] leading-tight font-semibold max-[431px]:text-[length:calc(var(--ui-font-base)*1.3125)] tracking-[-0.02em] text-foreground motion-safe:animate-rise-in">
                {t('chat:description')}
              </h1>
              <p className="text-[length:calc(var(--ui-font-base)*0.8125)] text-muted-foreground motion-safe:animate-rise-in motion-safe:[animation-delay:60ms]">
                {t('chat:home.sub')}
                <span className="max-sm:hidden"> · {t('chat:home.notSaved')}</span>
              </p>
            </div>
            <GettingStartedCard resume={false} />
            <div
              role="group"
              aria-label={t('chat:home.suggestionsLabel')}
              className="flex flex-wrap justify-center gap-2 motion-safe:animate-rise-in motion-safe:[animation-delay:200ms]"
            >
              {SUGGESTIONS.map((key) => {
                const text = t(`chat:home.suggestions.${key}`)
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`suggestion-${key}`}
                    onClick={() => fillComposer(text)}
                    className="rounded-[10px] bg-secondary px-3.5 py-1.5 text-[length:calc(var(--ui-font-base)*0.8125)] text-secondary-foreground shadow-[inset_0_0_0_0.8px_var(--border)] transition-[background-color,color,transform] duration-150 outline-hidden hover:-translate-y-px hover:bg-accent hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/40"
                  >
                    {text}
                  </button>
                )
              })}
            </div>
            <ResumeRecentLink className="motion-safe:animate-rise-in motion-safe:[animation-delay:260ms]" />
          </div>
        </div>
        {/* The composer stays put while the greeting scrolls. */}
        <div className="mx-auto w-full max-w-[calc(760px+2rem)] shrink-0 px-4 pt-2.5 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <ChatInput
            showSpeedToken={false}
            model={threadModel}
            initialMessage={true}
            groupOptions
            modelControl={
              isPhone ? undefined : (
                <DropdownModelProvider
                  variant="quiet"
                  model={threadModel}
                  useLastUsedModel={!threadModel}
                />
              )
            }
          />
        </div>
      </div>
    </ChatPaneDropZone>
  )
}
