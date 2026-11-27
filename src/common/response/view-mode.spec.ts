import {
  type APIUnfurledMediaItem,
  ButtonInteraction,
  ChatInputCommandInteraction,
  ComponentType,
  EmbedBuilder,
  type Message,
  MessageFlags,
  StringSelectMenuInteraction,
  TextDisplayBuilder,
} from 'discord.js'
import { vi } from 'vitest'
import { Logger } from '@src/common/logger.js'
import { UserError } from '@src/common/errors.js'
import { forgetDeprecationWarnings } from '@src/common/deprecation.js'
import { respond, responseOf } from '@src/common/response/response-state.js'
import { RENDERED_CONTAINER_ID, setPresenter, setViewMode, viewModeFor } from '@src/common/response/presenter.js'
import { type PresentedError, type ResponseContext, type ResponsePresenter, type ResponseView } from '@src/interface/index.js'
import { createDiscordError, createMockInteraction, createMockMessage, getResponse } from '@src/testing/index.js'
import { forgetStrictMocks, useStrictMocks } from '@src/testing/strict-mocks.js'

const { Ephemeral, IsComponentsV2 } = MessageFlags
/** Discord's code for a request body it refuses as too large. */
const ENTITY_TOO_LARGE = 40005

interface Payload {
  flags?: number
  content?: string | null
  embeds?: unknown[]
  components?: { type: number; id?: number; components?: { type: number; content?: string }[] }[]
  message?: string
}

let warned: string[]
beforeEach(() => {
  forgetStrictMocks()
  forgetDeprecationWarnings()
  useStrictMocks()
  warned = []
  vi.spyOn(Logger.prototype, 'warn').mockImplementation((text: unknown) => void warned.push(String(text)))
})
afterEach(() => vi.restoreAllMocks())
afterAll(() => forgetStrictMocks())

/** The payloads an interaction's answers sent, by method, as plain JSON. */
const calls = (interaction: object, method?: string): Payload[] =>
  getResponse(interaction as never)
    .calls.filter(call => method === undefined || call.method === method)
    .map(call => JSON.parse(JSON.stringify(call.payload ?? {})) as Payload)
const last = (interaction: object, method: string): Payload => calls(interaction, method).at(-1)!

const isContainer = (payload: Payload) =>
  payload.components?.[0]?.type === ComponentType.Container && payload.components[0].id === RENDERED_CONTAINER_ID && !payload.embeds?.length
const isEmbed = (payload: Payload) => (payload.embeds?.length ?? 0) > 0 && ((payload.flags ?? 0) & IsComponentsV2) === 0

/** A mock interaction on a client whose app answers with `mode`. */
function command(mode: 'embed' | 'v2' = 'v2') {
  const interaction = createMockInteraction(ChatInputCommandInteraction, { commandName: 'ping' })
  setViewMode(interaction.client, mode)
  return interaction
}
function button(message = createMockMessage(), mode: 'embed' | 'v2' = 'v2') {
  const interaction = createMockInteraction(ButtonInteraction, { customId: 'refresh', message })
  setViewMode(interaction.client, mode)
  return interaction
}

/** A presenter that records the form each view is drawn for. */
function recordingPresenter(client: object, text = (message: string) => message): ResponseContext['mode'][] {
  const modes: ResponseContext['mode'][] = []
  const presenter: ResponsePresenter = {
    loading: () => ({ text: 'Working' }),
    error: (context: ResponseContext, { message }: PresentedError): ResponseView => {
      modes.push(context.mode)
      return { title: 'Oops', text: text(message) }
    },
  }
  setPresenter(client, presenter)
  return modes
}

describe("viewMode's registration", () => {
  it("is 'embed' for a client nothing set, and follows what is set", () => {
    const client = {}
    expect(viewModeFor(client)).toBe('embed')
    setViewMode(client, 'v2')
    expect(viewModeFor(client)).toBe('v2')
    setViewMode(client, 'embed')
    expect(viewModeFor(client)).toBe('embed')
  })
})

describe("viewMode: 'v2' for the messages MeoCord starts", () => {
  it('replies to an unanswered command with a private container, and tells the presenter', async () => {
    const interaction = command()
    const modes = recordingPresenter(interaction.client)

    await respond(interaction).error(new UserError('Not yours.'))

    const reply = last(interaction, 'reply')
    expect(isContainer(reply)).toBe(true)
    expect(reply.flags).toBe(Ephemeral | IsComponentsV2)
    expect(modes).toEqual(['v2'])
  })

  it("answers with MeoCord's own view when the presenter's text is too long for a container", async () => {
    const interaction = command()
    recordingPresenter(interaction.client, () => 'y'.repeat(4050))
    const failed = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

    await respond(interaction).error(new UserError('Not yours.'))

    const reply = last(interaction, 'reply')
    expect(isContainer(reply)).toBe(true)
    expect(reply.components![0].components![0].content).not.toContain('yyyy')
    expect(failed).toHaveBeenCalledTimes(1)
  })

  it("replies with an embed, as before, under 'embed'", async () => {
    const interaction = command('embed')

    await respond(interaction).error(new UserError('Not yours.'))

    const reply = last(interaction, 'reply')
    expect(isEmbed(reply)).toBe(true)
    expect(reply.flags).toBe(Ephemeral)
  })

  it('follows up an answered command with a container', async () => {
    const interaction = command()
    await respond(interaction).send('first')

    await respond(interaction).error(new Error('down'))

    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
    expect(last(interaction, 'followUp').flags).toBe(Ephemeral | IsComponentsV2)
  })

  it('follows up with a container when Discord refuses the reply as answered elsewhere (40060)', async () => {
    const interaction = command()
    interaction.reply.mockRejectedValueOnce(createDiscordError(40060))

    await respond(interaction).error(new Error('down'))

    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })

  it("edits MeoCord's own deferral nothing was sent into into a container", async () => {
    const interaction = command()
    await respond(interaction).acknowledge()

    await respond(interaction).error(new Error('down'))

    const edit = last(interaction, 'editReply')
    expect(isContainer(edit)).toBe(true)
    expect(edit.flags).toBe(IsComponentsV2)
  })

  it("edits the app's own deferReply() nothing was sent into into a container", async () => {
    const interaction = command()
    await interaction.deferReply()

    await respond(interaction).error(new Error('down'))

    expect(isContainer(last(interaction, 'editReply'))).toBe(true)
  })

  it('edits the private deferral made for a slow presenter into a container', async () => {
    const interaction = command()
    setPresenter(interaction.client, { loading: () => ({ text: 'Working' }), error: async (_, { message }) => ({ text: message }) })

    await respond(interaction).error(new UserError('Not yours.'))

    expect(calls(interaction).map(call => call.flags)).toEqual([Ephemeral, IsComponentsV2])
    expect(isContainer(last(interaction, 'editReply'))).toBe(true)
  })

  it('replaces a public deferral with a private container, and edits it as V2 later', async () => {
    const interaction = command()
    await respond(interaction).acknowledge()
    await respond(interaction).error(new UserError('Not yours.'))
    const followUp = last(interaction, 'followUp')

    await respond(interaction).send({ embeds: [new EmbedBuilder().setDescription('card')], components: [new TextDisplayBuilder().setContent('card')] })

    expect(isContainer(followUp)).toBe(true)
    expect(getResponse(interaction).calls.map(call => call.method)).toEqual(['deferReply', 'deleteReply', 'followUp', 'editReply'])
    const edit = last(interaction, 'editReply')
    expect([edit.flags, 'embeds' in edit, typeof edit.message]).toEqual([IsComponentsV2, false, 'string'])
  })

  it('follows up a refused select-menu pick with a container, after the empty update that puts it back', async () => {
    const interaction = createMockInteraction(StringSelectMenuInteraction, { customId: 'pick', values: ['a'], message: createMockMessage() })
    setViewMode(interaction.client, 'v2')

    await respond(interaction).error(new UserError('Not that one.'))

    expect(calls(interaction, 'update')).toEqual([{}])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })

  it('follows up a pick on an embed message with a container when Discord refuses that update as answered elsewhere (40060)', async () => {
    const message = createMockMessage({ embeds: [new EmbedBuilder().setDescription('card').toJSON()] } as never)
    const interaction = createMockInteraction(StringSelectMenuInteraction, { customId: 'pick', values: ['a'], message })
    setViewMode(interaction.client, 'v2')
    interaction.update.mockRejectedValueOnce(createDiscordError(40060))

    await respond(interaction).error(new Error('down'))

    expect(getResponse(interaction).calls.map(call => call.method)).toEqual(['update', 'followUp'])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })
})

describe("viewMode: 'v2' and a deferral the app sent into unseen", () => {
  let failed: unknown[][]
  beforeEach(() => {
    failed = []
    vi.spyOn(Logger.prototype, 'error').mockImplementation((...args: unknown[]) => void failed.push(args))
  })
  const v2Card = () => ({ components: [new TextDisplayBuilder().setContent('card')], flags: IsComponentsV2 }) as const
  type Command = ReturnType<typeof command>
  /** The ways the app sends text into its deferral that discord.js doesn't record before MeoCord edits it. */
  const unseen: [string, (interaction: Command) => Promise<unknown>][] = [
    [
      'editReply() still in flight',
      async interaction => {
        // Discord has the edit; its response, on which discord.js marks the interaction replied, never comes
        const edited = (await interaction.fetchReply()).edit('Working on it')
        interaction.editReply.mockReturnValueOnce(new Promise<never>(() => undefined))
        void interaction.editReply('Working on it')
        await edited
      },
    ],
    ['an edit of the fetched reply', async interaction => (await interaction.fetchReply()).edit('Working on it')],
  ]
  const deferrals: [string, (interaction: Command) => Promise<unknown>][] = [
    ["the app's deferReply()", interaction => interaction.deferReply()],
    ["MeoCord's deferral", interaction => respond(interaction).acknowledge()],
  ]

  it.each(deferrals.flatMap(([deferral, defer]) => unseen.map(([way, send]) => [way, deferral, send, defer] as const)))(
    'clears the text %s put in %s when an error fills it with a container',
    async (_, __, send, defer) => {
      const interaction = command()
      await defer(interaction)
      await send(interaction)

      await respond(interaction).error(new Error('down'))

      const edit = last(interaction, 'editReply')
      expect([isContainer(edit), edit.content, edit.embeds]).toEqual([true, null, []])
      expect((await interaction.fetchReply()).content).toBe('')
      expect(failed).toEqual([])
    },
  )

  it('clears what the app put in the private deferral made for a slow presenter while it drew', async () => {
    const interaction = command()
    setPresenter(interaction.client, {
      loading: () => ({ text: 'Working' }),
      error: async (_context, { message }) => {
        await vi.waitUntil(() => interaction.deferred)
        await unseen[1][1](interaction)
        return { text: message }
      },
    })

    await respond(interaction).error(new Error('down'))

    const edit = last(interaction, 'editReply')
    expect([isContainer(edit), edit.content, edit.embeds]).toEqual([true, null, []])
    expect(failed).toEqual([])
  })

  it("clears it when the app's own container fills the deferral, and only then", async () => {
    const interaction = command()
    await interaction.deferReply()
    await unseen[1][1](interaction)

    await respond(interaction).send(v2Card())
    await respond(interaction).edit(v2Card())

    expect(calls(interaction, 'editReply').map(({ content, embeds }) => [content, embeds])).toEqual([[null, []], [undefined, undefined]])
  })

  it('clears it again when Discord refuses the container as too large and it goes without its file', async () => {
    const interaction = command()
    setPresenter(interaction.client, {
      loading: () => ({ text: 'Working' }),
      error: (_context, { message }) => ({ text: message, files: [{ name: 'error.png', data: Buffer.from('png') }] }),
    })
    await interaction.deferReply()
    await unseen[1][1](interaction)
    interaction.editReply.mockRejectedValueOnce(createDiscordError(ENTITY_TOO_LARGE))

    await respond(interaction).error(new Error('down'))

    expect(calls(interaction, 'editReply').map(({ content, embeds }) => [content, embeds])).toEqual([[null, []], [null, []]])
    expect(failed).toEqual([])
  })

  it("sends a container into a deferral under 'embed' without clearing it", async () => {
    const interaction = command('embed')
    await interaction.deferReply()

    await respond(interaction).send(v2Card())

    expect(Object.keys(last(interaction, 'editReply')).sort()).toEqual(['components', 'flags'])
  })
})

describe("viewMode: 'v2' and the messages that already exist", () => {
  it("adds an error to a private embed message as an embed, the message's own form", async () => {
    const interaction = button(createMockMessage({ flags: Ephemeral, embeds: [{ description: 'card' }] }))
    const modes = recordingPresenter(interaction.client)
    await respond(interaction).acknowledge()

    await respond(interaction).error(new Error('down'))

    const edit = last(interaction, 'editReply')
    expect([edit.embeds?.length, (edit.flags ?? 0) & IsComponentsV2]).toEqual([2, 0])
    expect(modes).toEqual(['embed'])
  })

  it('draws the error again for a container when it does not fit the embed message, fitting its text to 4000', async () => {
    const full = Array.from({ length: 10 }, () => ({ description: 'card' }))
    const interaction = button(createMockMessage({ flags: Ephemeral, embeds: full }))
    const modes = recordingPresenter(interaction.client)
    await respond(interaction).acknowledge()

    await respond(interaction).error(new Error('down'), { message: 'x'.repeat(5000) })

    const followUp = last(interaction, 'followUp')
    expect(isContainer(followUp)).toBe(true)
    expect(modes).toEqual(['embed', 'v2'])
    const shown = followUp.components![0].components![0].content!
    expect(shown.length).toBeLessThanOrEqual(4000)
  })

  it("keeps a lock's loading view on an embed message an embed", async () => {
    const interaction = button(createMockMessage({ embeds: [{ description: 'card' }] }))

    await respond(interaction).lock()

    const edit = last(interaction, 'editReply')
    expect([edit.embeds?.length, (edit.flags ?? 0) & IsComponentsV2]).toEqual([2, 0])
  })

  it('follows up after the restore of an embed message with a container, restoring the message as an embed', async () => {
    const interaction = button(createMockMessage({ embeds: [{ description: 'card' }] }))
    await respond(interaction).lock()

    await respond(interaction).error(new Error('down'))

    const restore = last(interaction, 'editReply')
    expect([restore.embeds?.length, (restore.flags ?? 0) & IsComponentsV2]).toEqual([1, 0])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })
})

describe("viewMode: 'v2' and a presenter that draws only containers asynchronously", () => {
  /** A presenter that draws an embed at once and a container later, which rejects when it `fails`, with the forms it drew. */
  const containerLater = (client: object, { fails = false } = {}): ResponseContext['mode'][] => {
    const modes: ResponseContext['mode'][] = []
    const drawnLater = async (text: string): Promise<ResponseView> => {
      if (fails) throw new Error('no image')
      return { title: 'Oops', text }
    }
    setPresenter(client, {
      loading: () => ({ text: 'Working' }),
      error: ({ mode }, { message }) => {
        modes.push(mode)
        return mode === 'v2' ? drawnLater(message) : { title: 'Oops', text: message }
      },
    })
    return modes
  }
  const methods = (interaction: object) => getResponse(interaction as never).calls.map(call => call.method)
  /** A private embed message, with room for an error unless `full`. */
  const privateEmbeds = ({ full = false } = {}) =>
    createMockMessage({ flags: Ephemeral, embeds: Array.from({ length: full ? 10 : 1 }, () => ({ description: 'card' })) })

  it('draws an unanswered click only as the container that fills its private deferral', async () => {
    const interaction = button(privateEmbeds())
    const modes = containerLater(interaction.client)

    await respond(interaction).error(new Error('down'))

    expect(modes).toEqual(['v2'])
    expect(methods(interaction)).toEqual(['deferReply', 'editReply'])
    expect(isContainer(last(interaction, 'editReply'))).toBe(true)
  })

  it("draws an unanswered pick only as the container that follows up the update putting its menu back", async () => {
    const interaction = createMockInteraction(StringSelectMenuInteraction, { customId: 'pick', values: ['a'], message: privateEmbeds() })
    setViewMode(interaction.client, 'v2')
    const modes = containerLater(interaction.client)

    await respond(interaction).error(new Error('down'))

    expect(modes).toEqual(['v2'])
    expect(methods(interaction)).toEqual(['update', 'followUp'])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })

  it("doesn't acknowledge again for the container drawn when an addition doesn't fit", async () => {
    const interaction = button(privateEmbeds({ full: true }))
    const modes = containerLater(interaction.client)
    await respond(interaction).acknowledge()

    await respond(interaction).error(new Error('down'))

    expect(modes).toEqual(['embed', 'v2'])
    expect(methods(interaction)).toEqual(['deferUpdate', 'followUp'])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
  })

  it("answers once with MeoCord's own container, and throws the failure, when only the second drawing fails", async () => {
    const interaction = button(privateEmbeds({ full: true }))
    const modes = containerLater(interaction.client, { fails: true })
    await respond(interaction).acknowledge()

    await expect(responseOf(interaction).presentAnswer(new Error('down'), { message: 'Broken.' })).rejects.toThrow('no image')

    expect(modes).toEqual(['embed', 'v2'])
    expect(methods(interaction)).toEqual(['deferUpdate', 'followUp'])
    expect(JSON.stringify(last(interaction, 'followUp'))).toContain('Broken.')
  })
})

describe("viewMode: 'v2' and a message's uploads", () => {
  /** A presenter whose error view carries a file named `name`. */
  const withFile = (name = 'error.png'): ResponsePresenter => ({
    loading: () => ({ text: 'Working' }),
    error: (_context, { message }) => ({ text: message, files: [{ name, data: Buffer.from('png') }] }),
  })
  const png = (name: string) => ({ name, attachment: Buffer.from('png') })
  /** The media a message's galleries show, through its containers, as it reads back. */
  const mediaOf = (message: Message): APIUnfurledMediaItem[] => {
    interface Node { type: number; items?: { media: APIUnfurledMediaItem }[]; components?: Node[] }
    const walk = (nodes: Node[]): APIUnfurledMediaItem[] =>
      nodes.flatMap(node => (node.type === ComponentType.MediaGallery ? node.items!.map(item => item.media) : walk(node.components ?? [])))
    return walk(message.components.map(component => component.toJSON() as Node))
  }
  /** The last edit discord.js received. */
  const lastEdit = (interaction: { editReply: unknown }) =>
    vi.mocked(interaction.editReply as (options: unknown) => unknown).mock.calls.at(-1)![0] as {
      attachments?: unknown[]
      components?: { components?: { items?: { media: { url: string } }[] }[] }[]
      embeds?: { image?: { url: string } }[]
    }

  it("keeps the error's upload linked when the app edits the deferral it filled, beside a file it adds", async () => {
    const interaction = command()
    setPresenter(interaction.client, withFile())
    await respond(interaction).acknowledge()
    await respond(interaction).error(new Error('down'))
    const reply = await interaction.fetchReply()
    const [shown] = mediaOf(reply)

    await respond(interaction).edit({ components: reply.components.map(component => component.toJSON()), files: [png('added.png')] } as never)

    expect(lastEdit(interaction).attachments).toEqual([{ id: shown.attachment_id, filename: 'error.png' }])
    expect(lastEdit(interaction).components?.[0].components?.[1].items?.[0].media.url).toBe('attachment://error.png')
    expect(mediaOf(await interaction.fetchReply())).toEqual([expect.objectContaining({ attachment_id: shown.attachment_id, loading_state: 2 })])
  })

  it("drops an app edit's content and embeds on that container, keeping its upload", async () => {
    const interaction = command()
    setPresenter(interaction.client, withFile())
    await respond(interaction).acknowledge()
    await respond(interaction).error(new Error('down'))
    const [shown] = mediaOf(await interaction.fetchReply())

    await respond(interaction).edit({ content: 'card', embeds: [new EmbedBuilder().setDescription('card')] })

    expect(last(interaction, 'editReply')).toEqual({ flags: IsComponentsV2 })
    expect(warned).toEqual([expect.stringContaining('Dropped the content and embeds of an answer to command "ping"')])
    expect(mediaOf(await interaction.fetchReply())).toEqual([expect.objectContaining({ attachment_id: shown.attachment_id, loading_state: 2 })])
  })

  it('keeps the upload of the private container that took a public deferral\'s place when the app edits it', async () => {
    const interaction = command()
    setPresenter(interaction.client, withFile())
    await respond(interaction).acknowledge()
    await respond(interaction).error(new UserError('Not yours.'))
    const followUp = (await vi.mocked(interaction.followUp).mock.results.at(-1)!.value) as Message
    const [shown] = mediaOf(followUp)

    await respond(interaction).edit({ components: followUp.components.map(component => component.toJSON()), files: [png('added.png')] } as never)

    expect(lastEdit(interaction).attachments).toEqual([{ id: shown.attachment_id, filename: 'error.png' }])
    expect(mediaOf(await interaction.fetchReply(followUp.id))).toEqual([expect.objectContaining({ attachment_id: shown.attachment_id, loading_state: 2 })])
  })

  it("restores an embed message's uploaded image as attachment://, and follows up without listing its uploads", async () => {
    const command = createMockInteraction(ChatInputCommandInteraction)
    const embeds = [new EmbedBuilder().setImage('attachment://card.png'), ...Array.from({ length: 9 }, () => new EmbedBuilder().setDescription('card'))]
    await command.reply({ embeds, files: [png('card.png')], flags: Ephemeral })
    const interaction = createMockInteraction(ButtonInteraction, { customId: 'refresh', message: await command.fetchReply() })
    setViewMode(interaction.client, 'v2')
    setPresenter(interaction.client, withFile())
    await respond(interaction).lock()

    await respond(interaction).error(new Error('down'))

    expect(lastEdit(interaction).embeds?.[0].image?.url).toBe('attachment://card.png')
    expect((await interaction.fetchReply()).embeds[0].toJSON().image).toMatchObject({ loading_state: 2 })
    const followUp = last(interaction, 'followUp')
    expect(isContainer(followUp)).toBe(true)
    expect(followUp).not.toHaveProperty('attachments')
  })

  /** A click on a private message of `count` embeds whose first shows its upload error.png, the name of the error's own file. */
  const onPrivateEmbeds = async (count: number) => {
    const command = createMockInteraction(ChatInputCommandInteraction)
    const embeds = Array.from({ length: count }, (_, index) => new EmbedBuilder().setDescription('card').setImage(index === 0 ? 'attachment://error.png' : null))
    await command.reply({ embeds, files: [png('error.png')], flags: Ephemeral })
    const interaction = createMockInteraction(ButtonInteraction, { customId: 'refresh', message: await command.fetchReply() })
    setViewMode(interaction.client, 'v2')
    setPresenter(interaction.client, withFile())
    await respond(interaction).acknowledge()
    return interaction
  }
  /** The names of the files each call to `method` carried. */
  const filesSent = (interaction: ButtonInteraction, method: 'editReply' | 'followUp') =>
    vi.mocked(interaction[method] as (options: unknown) => unknown).mock.calls.map(([sent]) => (sent as { files?: { name: string }[] }).files?.map(file => file.name))

  it("follows up in a container with a file named like an upload of the embed message it doesn't fit, without a warning", async () => {
    const interaction = await onPrivateEmbeds(10)

    await respond(interaction).error(new Error('down'))

    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
    expect(filesSent(interaction, 'followUp')).toEqual([['error.png']])
    expect(warned).toEqual([])
  })

  it('adds an error to a private embed message as an embed without its file named like an upload there, warning once', async () => {
    const interaction = await onPrivateEmbeds(1)

    await respond(interaction).error(new Error('down'))

    const edit = last(interaction, 'editReply')
    expect([edit.embeds?.length, (edit.flags ?? 0) & IsComponentsV2]).toEqual([2, 0])
    expect(filesSent(interaction, 'editReply')).toEqual([undefined])
    expect(warned).toEqual([expect.stringContaining('error.png is named like a file the message keeps')])
    expect(interaction.followUp).not.toHaveBeenCalled()
  })

  it('follows up in a container again without its file when Discord refuses it as too large', async () => {
    const interaction = await onPrivateEmbeds(10)
    vi.mocked(interaction.followUp).mockRejectedValueOnce(createDiscordError(ENTITY_TOO_LARGE))

    await respond(interaction).error(new Error('down'))

    expect(filesSent(interaction, 'followUp')).toEqual([['error.png'], undefined])
    expect(isContainer(last(interaction, 'followUp'))).toBe(true)
    expect(warned).toEqual([expect.stringContaining('Discord refused them as too large')])
  })
})
