import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  processAttachmentsForSend,
  MissingAttachmentError,
  isMissingFileError,
  describeAttachmentFailure,
  resolveDocumentMode,
  type AttachmentProcessingResult,
} from '../attachmentProcessing'
import type { Attachment } from '@/types/attachment'

// Minimal mock for ServiceHub methods used by processAttachmentsForSend
const createMockServiceHub = (overrides: Record<string, unknown> = {}) => ({
  uploads: () => ({
    ingestImage: vi
      .fn()
      .mockResolvedValue({ id: 'img-1', size: 100 }),
    ingestFileAttachment: vi
      .fn()
      .mockResolvedValue({ id: 'doc-1', size: 500, chunkCount: 3 }),
    ingestFileAttachmentForProject: vi
      .fn()
      .mockResolvedValue({ id: 'proj-doc-1', size: 500, chunkCount: 5 }),
    ...overrides,
  }),
  rag: () => ({
    parseDocument: vi.fn().mockResolvedValue('parsed document text'),
  }),
})

const docAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'report.pdf',
  type: 'document',
  path: '/tmp/report.pdf',
  fileType: 'pdf',
  ...overrides,
})

const imageAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  name: 'photo.jpg',
  type: 'image',
  base64: 'abc123',
  mimeType: 'image/jpeg',
  ...overrides,
})

describe('processAttachmentsForSend', () => {
  const threadId = 'thread-1'

  describe('images', () => {
    it('ingests unprocessed images and returns them with id', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(1)
      expect(result.processedAttachments[0].id).toBe('img-1')
      expect(result.processedAttachments[0].processed).toBe(true)
    })

    it('skips already-processed images', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment({ processed: true, id: 'existing-id' })

      const result = await processAttachmentsForSend({
        attachments: [img],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-id')
      expect(hub.uploads().ingestImage).not.toHaveBeenCalled()
    })
  })

  // AtomicBot-ai/Atomic-Chat#445: a picked .html file reached the model as
  // readable text, so it could not edit the tags and classes it was asked about.
  describe('documents — HTML source', () => {
    const source = '<div class="split-66-33"><p>Hi</p></div>'
    const htmlDoc = (overrides: Partial<Attachment> = {}) =>
      docAttachment({
        name: 'page.html',
        path: '/tmp/page.html',
        fileType: 'html',
        parseMode: 'inline',
        ...overrides,
      })
    const send = async (
      doc: Attachment,
      raw = source,
      extra: Record<string, unknown> = {}
    ) => {
      // As the parser does: HTML becomes readable text, plain text stays as is.
      const parseDocument = vi.fn(async (_path: string, type?: string) =>
        type === 'text/plain' ? raw : 'Hi'
      )
      const hub = { ...createMockServiceHub(), rag: () => ({ parseDocument }) }
      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        ...extra,
      })
      return { sent: result.processedAttachments[0], parseDocument }
    }

    it.each(['html', 'htm', 'xhtml', 'HTML', 'text/html'])(
      'puts the source of a %s file in the prompt',
      async (fileType) => {
        const { sent } = await send(htmlDoc({ fileType }))
        expect(sent.injectionMode).toBe('inline')
        expect(sent.inlineContent).toBe(source)
      }
    )

    it('does so for a model that cannot search files', async () => {
      const { sent } = await send(htmlDoc({ parseMode: 'embeddings' }), source, {
        modelSupportsTools: false,
      })
      expect(sent.inlineContent).toBe(source)
    })

    it('sends the readable text when the source is over the budget', async () => {
      const { sent } = await send(htmlDoc({ parseMode: 'auto' }), source, {
        contextThreshold: 5,
        estimateTokens: async (text: string) => text.length,
      })
      expect(sent.injectionMode).toBe('inline')
      expect(sent.inlineContent).toBe('Hi')
    })

    it('sends the readable text of a very large page when no budget is known', async () => {
      const { sent } = await send(htmlDoc(), `<p>${'x'.repeat(60_000)}</p>`)
      expect(sent.inlineContent).toBe('Hi')
    })

    // The window is known but nothing of it is left, or the chat is in a
    // project, where no routing budget is passed.
    it.each([0, 5])('sends the readable text when %i tokens are left for it', async (room) => {
      const { sent } = await send(htmlDoc(), source, {
        inlineRoom: room,
        estimateTokens: async (text: string) => text.length,
      })
      expect(sent.inlineContent).toBe('Hi')
    })

    it('leaves the search index on the readable text', async () => {
      const { sent, parseDocument } = await send(htmlDoc({ parseMode: 'embeddings' }))
      expect(sent.injectionMode).toBe('embeddings')
      expect(sent.fileType).toBe('html')
      expect(parseDocument).not.toHaveBeenCalled()
    })
  })

  describe('documents — parseMode routing', () => {
    it('uses inline mode when parseMode is "inline"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toBe(
        'parsed document text'
      )
      expect(result.hasEmbeddedDocuments).toBe(false)
    })

    it('sends text read in the composer inline without touching disk', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        name: 'pasted-text-1.txt',
        path: 'pasted-text-1.txt',
        parseMode: 'inline',
        processed: true,
        inlineContent: 'a very large paste',
      })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toBe('a very large paste')
      expect(result.hasEmbeddedDocuments).toBe(false)
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('sends a paste inline even when the processed flag was lost', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        name: 'pasted-text-1.txt',
        path: 'pasted-text-1.txt',
        inlineContent: 'x'.repeat(22_000),
      })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
      expect(result.processedAttachments[0].inlineContent).toHaveLength(22_000)
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('never sends a bare name to the indexer: it fails with a plain error', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ name: 'pasted-text-1.txt', path: 'pasted-text-1.txt' })

      const run = processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      await expect(run).rejects.toBeInstanceOf(MissingAttachmentError)
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('uses embeddings mode when parseMode is "embeddings"', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.processedAttachments[0].id).toBe('doc-1')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })

    // An `__init__.py` among the files kept the whole message from being sent:
    // "No embedding model is installed".
    it.each([
      ['a model that can search files', true],
      ['one that cannot', false],
    ])('sends an empty file as such to %s', async (_, modelSupportsTools) => {
      const ingestFileAttachment = vi.fn()
      const result = await processAttachmentsForSend({
        attachments: [{ name: '__init__.py', type: 'document', path: '/p/__init__.py', fileType: 'py' }],
        threadId,
        serviceHub: {
          uploads: () => ({ ingestFileAttachment }),
          rag: () => ({ parseDocument: vi.fn().mockResolvedValue('\n') }),
        } as any,
        parsePreference: 'inline',
        modelSupportsTools,
      })
      expect(ingestFileAttachment).not.toHaveBeenCalled()
      expect(result.hasEmbeddedDocuments).toBe(false)
      expect(result.processedAttachments[0]).toMatchObject({
        name: '__init__.py',
        processed: true,
        injectionMode: 'inline',
        inlineContent: '(There is no text in this file.)',
      })
    })

    it('falls back to embeddings when inline parsing fails', async () => {
      const failingParse = vi.fn().mockRejectedValue(new Error('parse failed'))
      const hub = {
        ...createMockServiceHub(),
        rag: () => ({ parseDocument: failingParse }),
      }
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      // Falls back to embeddings since parsedContent is absent
      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })

    // janhq/jan#9388: an embedded document is read back through the retrieval
    // tool, which a model without tool support can never call.
    describe('for a model without tool support', () => {
      it('inlines a document whatever the preference', async () => {
        const hub = createMockServiceHub()
        const doc = docAttachment({ parseMode: 'embeddings' })

        const result = await processAttachmentsForSend({
          attachments: [doc],
          threadId,
          serviceHub: hub as any,
          parsePreference: 'embeddings',
          modelSupportsTools: false,
        })

        expect(result.processedAttachments[0].injectionMode).toBe('inline')
        expect(result.processedAttachments[0].inlineContent).toBe('parsed document text')
        expect(result.hasEmbeddedDocuments).toBe(false)
      })

      it('inlines an auto document past the inline budget', async () => {
        const hub = createMockServiceHub()
        const doc = docAttachment({ parseMode: 'auto' })

        const result = await processAttachmentsForSend({
          attachments: [doc],
          threadId,
          serviceHub: hub as any,
          parsePreference: 'auto',
          contextThreshold: 1,
          estimateTokens: async () => 10_000,
          modelSupportsTools: false,
        })

        expect(result.processedAttachments[0].injectionMode).toBe('inline')
      })

      it('inlines a project document instead of embedding it', async () => {
        const hub = createMockServiceHub()
        const doc = docAttachment()

        const result = await processAttachmentsForSend({
          attachments: [doc],
          threadId,
          projectId: 'project-1',
          serviceHub: hub as any,
          parsePreference: 'auto',
          modelSupportsTools: false,
        })

        expect(result.processedAttachments[0].injectionMode).toBe('inline')
        expect(result.hasEmbeddedDocuments).toBe(false)
      })

      it('rejects a document that cannot be read as text', async () => {
        const failingParse = vi.fn().mockRejectedValue(new Error('parse failed'))
        const hub = {
          ...createMockServiceHub(),
          rag: () => ({ parseDocument: failingParse }),
        }

        await expect(
          processAttachmentsForSend({
            attachments: [docAttachment({ parseMode: 'inline' })],
            threadId,
            serviceHub: hub as any,
            parsePreference: 'auto',
            modelSupportsTools: false,
          })
        ).rejects.toThrow(/can't search files/)
      })
    })

    it('skips already-processed documents', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({
        processed: true,
        id: 'existing-doc',
        injectionMode: 'embeddings',
      })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].id).toBe('existing-doc')
      expect(hub.uploads().ingestFileAttachment).not.toHaveBeenCalled()
    })

    it('forces embeddings for project files', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'inline' })

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        projectId: 'proj-1',
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments[0].injectionMode).toBe('embeddings')
      expect(result.processedAttachments[0].id).toBe('proj-doc-1')
    })
  })

  describe('auto mode with perFileChoices', () => {
    it('respects per-file user choice for auto-mode documents', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'auto' })
      const choices = new Map<string, 'inline' | 'embeddings'>([
        ['/tmp/report.pdf', 'inline'],
      ])

      const result = await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        perFileChoices: choices,
      })

      expect(result.processedAttachments[0].injectionMode).toBe('inline')
    })
  })

  describe('callbacks', () => {
    it('calls updateAttachmentProcessing for each document', async () => {
      const hub = createMockServiceHub()
      const doc = docAttachment({ parseMode: 'embeddings' })
      const updateFn = vi.fn()

      await processAttachmentsForSend({
        attachments: [doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        updateAttachmentProcessing: updateFn,
      })

      // Called with 'processing' then 'done'
      expect(updateFn).toHaveBeenCalledWith('report.pdf', 'processing')
      expect(updateFn).toHaveBeenCalledWith(
        'report.pdf',
        'done',
        expect.objectContaining({ processed: true, injectionMode: 'embeddings' })
      )
    })

    it('fires onIngestProgress for multi-file uploads', async () => {
      const hub = createMockServiceHub()
      const docs = [
        docAttachment({ name: 'a.pdf', path: '/a.pdf', parseMode: 'embeddings' }),
        docAttachment({ name: 'b.pdf', path: '/b.pdf', parseMode: 'embeddings' }),
      ]
      const progressFn = vi.fn()

      await processAttachmentsForSend({
        attachments: docs,
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
        onIngestProgress: progressFn,
      })

      // Initial: {completed: 0, total: 2}, then increments
      expect(progressFn).toHaveBeenCalledWith({ completed: 0, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 1, total: 2 })
      expect(progressFn).toHaveBeenCalledWith({ completed: 2, total: 2 })
    })
  })

  describe('mixed attachments', () => {
    it('processes images and documents together', async () => {
      const hub = createMockServiceHub()
      const img = imageAttachment()
      const doc = docAttachment({ parseMode: 'embeddings' })

      const result = await processAttachmentsForSend({
        attachments: [img, doc],
        threadId,
        serviceHub: hub as any,
        parsePreference: 'auto',
      })

      expect(result.processedAttachments).toHaveLength(2)
      expect(result.processedAttachments[0].type).toBe('image')
      expect(result.processedAttachments[1].type).toBe('document')
      expect(result.hasEmbeddedDocuments).toBe(true)
    })
  })
})

describe('ingestion routing helpers', () => {
  it('needsIngestionChoice asks for auto only without a budget', async () => {
    const { needsIngestionChoice } = await import('../attachmentProcessing')
    const doc = docAttachment()
    expect(needsIngestionChoice(doc, 'auto', false)).toBe(true)
    expect(needsIngestionChoice(doc, 'auto', true)).toBe(false)
    expect(needsIngestionChoice(doc, 'prompt', true)).toBe(true)
    expect(needsIngestionChoice(doc, 'inline', false)).toBe(false)
    expect(
      needsIngestionChoice(docAttachment({ processed: true }), 'prompt', false)
    ).toBe(false)
    expect(
      needsIngestionChoice(docAttachment({ parseMode: 'inline' }), 'auto', false)
    ).toBe(false)
  })

  it('resolveAutoInlineBudget is undefined without a window or ratio', async () => {
    const { resolveAutoInlineBudget } = await import('../attachmentProcessing')
    expect(resolveAutoInlineBudget(null, undefined, 0.75)).toBeUndefined()
    expect(resolveAutoInlineBudget({ id: 'm' }, undefined, 0)).toBeUndefined()
  })

  it('applyIngestionChoices records the pick as parseMode by path', async () => {
    const { applyIngestionChoices } = await import('../attachmentProcessing')
    const out = applyIngestionChoices(
      [docAttachment({ path: '/a' }), docAttachment({ path: '/b' })],
      new Map([['/a', 'inline']])
    )
    expect(out[0].parseMode).toBe('inline')
    expect(out[1].parseMode).toBeUndefined()
  })

  it('auto inlines a small document when a threshold and estimator are given', async () => {
    const hub = createMockServiceHub()
    const result = await processAttachmentsForSend({
      attachments: [docAttachment()],
      threadId: 't',
      serviceHub: hub as any,
      parsePreference: 'auto',
      contextThreshold: 1000,
      estimateTokens: async () => 10,
    })
    expect(result.processedAttachments[0].injectionMode).toBe('inline')
  })
})

describe("an already-embedded document", () => {
  it("stays embedded when it also carries text", async () => {
    const result = await processAttachmentsForSend({
      attachments: [
        {
          name: "a.pdf",
          type: "document",
          path: "C:/a.pdf",
          id: "file-1",
          processed: true,
          injectionMode: "embeddings",
          inlineContent: "preview text",
        } as Attachment,
      ],
      threadId: "t",
      serviceHub: createMockServiceHub() as any,
      parsePreference: "auto",
    } as any)
    expect(result.processedAttachments[0].injectionMode).toBe("embeddings")
    expect(result.hasEmbeddedDocuments).toBe(true)
  })

  it("still treats text read in the composer as inline", async () => {
    const result = await processAttachmentsForSend({
      attachments: [
        { name: "p.txt", type: "document", inlineContent: "pasted" } as Attachment,
      ],
      threadId: "t",
      serviceHub: createMockServiceHub() as any,
      parsePreference: "auto",
    } as any)
    expect(result.processedAttachments[0].injectionMode).toBe("inline")
    expect(result.hasEmbeddedDocuments).toBe(false)
  })
})

describe("attachment failure wording", () => {
  it("recognises a backend file-not-found object", () => {
    const err = { ioError: "The system cannot find the file specified. (os error 2)" }
    expect(isMissingFileError(err)).toBe(true)
    expect(isMissingFileError(new Error("boom"))).toBe(false)
  })

  it("recognises a missing attachment and common file-gone wording", () => {
    expect(isMissingFileError(new MissingAttachmentError("a.pdf"))).toBe(true)
    expect(isMissingFileError(new Error("No such file or directory (os error 2)"))).toBe(true)
    expect(isMissingFileError(new Error("The system cannot find the path specified."))).toBe(true)
  })

  it("does not call a missing model, thread or provider a missing file", () => {
    expect(isMissingFileError(new Error("embedding model not found"))).toBe(false)
    expect(isMissingFileError(new Error("thread not found"))).toBe(false)
    expect(isMissingFileError(new Error("provider openai not found"))).toBe(false)
  })

  it("never describes a failure as raw JSON", () => {
    expect(describeAttachmentFailure({ weird: 1 })).toBe("Unknown error")
    expect(describeAttachmentFailure(new Error("disk full"))).toBe("disk full")
  })

  it("reads the sentence out of a backend error enum sent as JSON text", () => {
    const sentence = "Could not read this PDF. It may be corrupted."
    const json = JSON.stringify({ ParseError: sentence })
    // Both the toast on the failed file and the one for the unsent message.
    expect(describeAttachmentFailure(new Error(json))).toBe(sentence)
    expect(describeAttachmentFailure(json)).toBe(sentence)
    expect(describeAttachmentFailure({ ParseError: sentence })).toBe(sentence)
    expect(describeAttachmentFailure(new Error('{"a":1,"b":2}'))).toBe(
      "Unknown error"
    )
  })
})

describe('resolveDocumentMode', () => {
  const base = { needsInline: false } as const
  it.each([
    ['inline preference', { ...base, preference: 'inline' as const }, 'inline'],
    ['embeddings preference', { ...base, preference: 'embeddings' as const }, 'embeddings'],
    ['auto, small document', { ...base, preference: 'auto' as const, tokenCount: 100, contextThreshold: 1000 }, 'inline'],
    ['auto, large document', { ...base, preference: 'auto' as const, tokenCount: 5000, contextThreshold: 1000 }, 'embeddings'],
    ['auto, no estimate falls back to embeddings', { ...base, preference: 'auto' as const, contextThreshold: 1000 }, 'embeddings'],
    ['auto, no estimate uses the fallback mode', { ...base, preference: 'auto' as const, autoFallbackMode: 'inline' as const }, 'inline'],
    ['auto, user override beats size', { ...base, preference: 'auto' as const, userChoice: 'embeddings' as const, tokenCount: 1, contextThreshold: 1000 }, 'embeddings'],
    ['prompt takes the user choice', { ...base, preference: 'prompt' as const, userChoice: 'inline' as const }, 'inline'],
    ['prompt without a choice is embeddings', { ...base, preference: 'prompt' as const }, 'embeddings'],
    ['project files are embedded', { ...base, preference: 'inline' as const, projectId: 'p1' }, 'embeddings'],
    ['a model without tools gets it inline, even in a project', { preference: 'embeddings' as const, projectId: 'p1', needsInline: true }, 'inline'],
  ])('%s', (_name, input, expected) => {
    expect(resolveDocumentMode(input)).toBe(expected)
  })
})
