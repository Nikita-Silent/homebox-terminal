import type { H3Event } from 'h3'

const MAX_BODY_BYTES = 64 * 1024

/** The request body up to 64 KB, or `null` when it is larger. h3 and the SDK would go on buffering it even after a refusal. */
export async function readLimitedBody(event: H3Event): Promise<Buffer<ArrayBuffer> | null> {
  const tooLarge = () => {
    // Node closes the connection right after the answer, and the rest is never received.
    event.node.res.setHeader('Connection', 'close')
    return null
  }
  if (Number(event.node.req.headers['content-length']) > MAX_BODY_BYTES) return tooLarge()
  const chunks: Buffer[] = []
  let size = 0
  // Leaving the loop must not destroy the socket: the refusal still has to be sent.
  for await (const chunk of event.node.req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return tooLarge()
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
