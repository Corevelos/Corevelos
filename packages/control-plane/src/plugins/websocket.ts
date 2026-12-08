/**
 * The WebSocket layer, registered once for the whole service.
 *
 * `@fastify/websocket` has to be in place before any route that upgrades, and it
 * needs two decisions made here rather than per route:
 *
 * - **A frame size limit.** Terminal input is keystrokes and pastes; nothing
 *   legitimate approaches a megabyte, and `ws` buffers a frame in memory before
 *   any handler sees it.
 * - **Subprotocol selection**, which is how a browser presents a bearer token —
 *   see `selectSubprotocol`.
 */
import fastifyWebsocket from '@fastify/websocket'
import type { FastifyPluginAsync } from 'fastify'
import fp from 'fastify-plugin'

import { PTY_BEARER_SUBPROTOCOL_PREFIX, PTY_SUBPROTOCOL } from '@corevelos/contract'

/** Largest single frame. Comfortably above a large paste, far below a memory risk. */
export const MAX_FRAME_BYTES = 1024 * 1024

/**
 * Picks the subprotocol to confirm in the handshake.
 *
 * A browser cannot set `Authorization` on a WebSocket, so a bearer may arrive as a
 * `corevelos.bearer.<jwt>` entry in the offered list (see the auth plugin). Those
 * entries are credentials, not protocols: selecting one would echo the token back
 * in a response header, and into any proxy log along the way. So the credential
 * carriers are filtered out and a real protocol is chosen from what remains.
 *
 * Returning `false` leaves the response header off entirely, which is what a
 * client offering nothing but a credential should get.
 */
export function selectSubprotocol(offered: Set<string>): string | false {
  const usable = [...offered].filter((entry) => !entry.startsWith(PTY_BEARER_SUBPROTOCOL_PREFIX))
  if (usable.includes(PTY_SUBPROTOCOL)) return PTY_SUBPROTOCOL
  return usable[0] ?? false
}

const websocketPlugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(fastifyWebsocket, {
    options: {
      maxPayload: MAX_FRAME_BYTES,
      handleProtocols: selectSubprotocol,
    },
  })
}

export default fp(websocketPlugin, { name: 'corevelos-websocket', fastify: '5.x' })
