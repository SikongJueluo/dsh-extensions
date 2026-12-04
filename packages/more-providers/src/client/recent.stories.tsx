import { useEffect, useMemo } from 'react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { Button, Root } from '@dsh-extensions/ui'
import { translator } from './messages'
import { DialogRecentModels } from './recent'
import {
  createRecentDialogController,
  type RecentDialogRequest,
  type RecentModelChoice,
} from './recent-models'

const t = translator({
  title: 'Recent models',
  description: 'Choose a model. Its current default thinking strength will be used.',
  close: 'Close recent models',
  loading: 'Loading recent models…',
  empty: 'No recent models are currently available.',
  refresh: 'Refresh models',
  refreshFailed: 'Could not refresh recent models: {detail}',
  retry: 'Retry',
  selecting: 'Selecting…',
  selectFailed: 'Could not select this model: {detail}',
  noLongerAvailable: 'This model is no longer available. Refresh recent models to try again.',
  defaultEffort: 'Default: {effort}',
})

const models: RecentModelChoice[] = [
  {
    provider: 'deepseek',
    model: 'deepseek-v3.2',
    usedAt: 20,
    providerName: 'DeepSeek',
    modelName: 'DeepSeek V3.2',
    defaultEffort: { id: 'high', name: 'High' },
  },
  {
    provider: 'openai-compatible',
    model: 'deepseek-v3.2',
    usedAt: 10,
    providerName: 'OpenAI-compatible gateway',
    modelName: 'DeepSeek V3.2',
  },
]

function RecentPreview({
  fixture,
  failSelection = false,
}: {
  fixture: RecentDialogRequest
  failSelection?: boolean
}) {
  const controller = useMemo(() => createRecentDialogController(), [])
  const services = useMemo(
    () => ({
      load: async () => fixture.models.slice(),
      refs: async () => fixture.models.map(({ provider, model }) => ({ provider, model })),
      select: async () => {
        if (failSelection)
          throw new Error('session/model-unavailable: provider declined the request')
      },
    }),
    [failSelection, fixture.models],
  )
  useEffect(() => {
    controller.open(fixture)
  }, [controller, fixture])

  return (
    <Root className="dshx:min-h-56 dshx:min-w-[min(440px,94vw)] dshx:p-4">
      <Button onClick={() => controller.open(fixture)} variant="secondary">
        Open Recent models
      </Button>
      <DialogRecentModels controller={controller} services={services} t={t} />
    </Root>
  )
}

const meta = {
  title: 'more-providers/Recent models',
  parameters: { layout: 'padded' },
} satisfies Meta

export default meta
type Story = StoryObj<typeof meta>

export const MultipleProviders: Story = {
  render: () => (
    <RecentPreview
      fixture={{
        sessionId: 'session-story',
        signal: new AbortController().signal,
        models,
        refreshFailure: undefined,
      }}
    />
  ),
}

export const EmptyHistory: Story = {
  render: () => (
    <Root className="dshx:max-w-sm dshx:p-4">
      <p className="dshx:text-xs dshx:text-fg-muted">
        The composer keeps the Recent entry hidden until at least one recorded model is currently
        available.
      </p>
    </Root>
  ),
}

export const NoCurrentCatalogMatches: Story = {
  render: () => (
    <RecentPreview
      fixture={{
        sessionId: 'session-story',
        signal: new AbortController().signal,
        models: [],
        refreshFailure: undefined,
      }}
    />
  ),
}

export const SelectionFailure: Story = {
  render: () => (
    <RecentPreview
      fixture={{
        sessionId: 'session-story',
        signal: new AbortController().signal,
        models,
        refreshFailure: undefined,
      }}
      failSelection
    />
  ),
}
