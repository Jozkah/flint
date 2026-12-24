/**
 * The shell owns the router, so it is the one that tells split view which
 * conversation was opened.
 */
import { act, render, waitFor } from '@testing-library/react'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { expect, it } from 'vitest'
import {
  PRIMARY_PANE,
  useSplitConversation,
} from '@/hooks/useSplitConversation'
import { KeyboardShortcutsProvider } from '@/providers/KeyboardShortcuts'

it('shows the chat that is opened, whichever pane stood in front of it', async () => {
  const root = createRootRoute({
    component: () => (
      <>
        <KeyboardShortcutsProvider />
        <Outlet />
      </>
    ),
  })
  const chat = createRoute({
    getParentRoute: () => root,
    path: '/threads/$threadId',
    component: () => <p>the chat</p>,
  })
  const router = createRouter({
    routeTree: root.addChildren([chat]),
    history: createMemoryHistory({ initialEntries: ['/threads/thread-a'] }),
  })
  // The test's own small router, not the app's registered one.
  const { findByText } = render(<RouterProvider router={router as never} />)
  await findByText('the chat')
  act(() =>
    useSplitConversation.setState({
      panes: [{ id: 'pane-2', kind: 'chat', refId: 'thread-b' }],
      sizes: [0.5, 0.5],
      activePane: 'pane-2',
    })
  )

  await act(() => router.navigate({ to: '/threads/thread-a' }))

  await waitFor(() =>
    expect(useSplitConversation.getState().activePane).toBe(PRIMARY_PANE)
  )
})
