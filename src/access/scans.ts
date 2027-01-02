import type { FieldAccess, PayloadRequest } from 'payload'

const toId = (value: unknown): string | undefined => {
  if (!value) return undefined
  if (typeof value === 'object') return String((value as { id: string | number }).id)
  return String(value)
}

/**
 * The user behind the Provider of a Valuable (`valuable.provider.user`), or null.
 * Cached on `req.context`, so a list of Scans costs one lookup per Valuable,
 * not one per field.
 */
export const providerUserOfValuable = async (
  req: PayloadRequest,
  valuable: unknown,
): Promise<string | null> => {
  const valuableId = toId(valuable)
  if (!valuableId) return null

  const cache = (req.context.providerUserByValuable ??= new Map()) as Map<
    string,
    Promise<string | null>
  >

  if (!cache.has(valuableId)) {
    cache.set(
      valuableId,
      (async () => {
        const found = await req.payload.findByID({
          collection: 'valuables',
          id: valuableId,
          depth: 0,
          select: { provider: true },
          overrideAccess: true,
          disableErrors: true,
        })
        const providerId = toId(found?.provider)
        if (!providerId) return null

        const provider = await req.payload.findByID({
          collection: 'providers',
          id: providerId,
          depth: 0,
          select: { user: true },
          overrideAccess: true,
          disableErrors: true,
        })
        return toId(provider?.user) ?? null
      })(),
    )
  }

  return cache.get(valuableId)!
}

/**
 * Read access for a Scan's private fields (Game asset, Source, pending upload):
 * admins, and the Provider of the Scan's Valuable.
 */
export const canReadPrivateScanFields: FieldAccess = async ({ req, doc }) => {
  const { user } = req
  if (!user) return false
  if (user.role === 'admin') return true
  if (user.role !== 'provider') return false

  const ownerId = await providerUserOfValuable(req, doc?.valuable)
  return ownerId !== null && ownerId === String(user.id)
}

/**
 * Who may upload a Scan file for a Valuable (scan-storage-spec §3.4, §3.8):
 * admins, and the Provider of the Valuable. Everyone else gets 403.
 */
export const mayUploadScan = async (req: PayloadRequest, valuable: unknown): Promise<boolean> => {
  const { user } = req
  if (!user) return false
  if (user.role === 'admin') return true
  if (user.role !== 'provider') return false

  const ownerId = await providerUserOfValuable(req, valuable)
  return ownerId !== null && ownerId === String(user.id)
}

/** For fields only the server sets (through the Local API with `overrideAccess`). */
export const serverOnly: FieldAccess = () => false
