import {
  Forbidden,
  getPayload,
  Payload,
  RequiredDataFromCollectionSlug,
  ValidationError,
} from 'payload'
import config from '@/payload.config'
import type { User, Valuable } from '@/payload-types'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

let payload: Payload
let clientA: User
let clientB: User
let admin: User
let valuable: Valuable
let freeValuable: Valuable

// The generated create type requires server-owned fields (origin, price, paymentStatus) that clients never send,
// so client-shaped create data is cast to it, like the empty payloads in access-control.int.spec.ts.
type UserValuableCreateData = RequiredDataFromCollectionSlug<'user-valuables'>

describe('user-valuables ("collect a valuable") access control', () => {
  beforeAll(async () => {
    const payloadConfig = await config
    payload = await getPayload({ config: payloadConfig })

    clientA = await payload.create({
      collection: 'users',
      data: {
        email: 'collect-a@test.local',
        password: 'test1234',
        surname: 'A',
        name: 'Client',
        role: 'client',
      },
      disableVerificationEmail: true,
    })
    clientB = await payload.create({
      collection: 'users',
      data: {
        email: 'collect-b@test.local',
        password: 'test1234',
        surname: 'B',
        name: 'Client',
        role: 'client',
      },
      disableVerificationEmail: true,
    })
    admin = await payload.create({
      collection: 'users',
      data: {
        email: 'collect-admin@test.local',
        password: 'test1234',
        surname: 'Admin',
        name: 'Test',
        role: 'admin',
      },
      disableVerificationEmail: true,
    })

    const media = await payload.create({
      collection: 'media',
      data: { alt: 'test icon' },
      file: {
        data: Buffer.from('test'),
        mimetype: 'text/plain',
        name: 'test-icon.txt',
        size: 4,
      },
    })

    const category = await payload.create({
      collection: 'categories',
      data: { name: 'Test Category', icon: media.id },
    })
    const provider = await payload.create({
      collection: 'providers',
      data: { name: 'Test Provider', user: admin.id },
    })
    const site = await payload.create({
      collection: 'sites',
      data: {
        title: 'Test Site',
        provider: provider.id,
        time: '9-5',
        location: [10, 50],
        address: 'Test Address',
        isAvailable: true,
      },
    })
    valuable = await payload.create({
      collection: 'valuables',
      data: {
        site: site.id,
        publisher: admin.id,
        provider: provider.id,
        type: 'Artefact',
        title: 'Test Valuable',
        category: category.id,
        data: { title: 'Test Valuable' },
        location: [10, 50],
        price: 100,
      },
    })
    freeValuable = await payload.create({
      collection: 'valuables',
      data: {
        site: site.id,
        publisher: admin.id,
        provider: provider.id,
        type: 'Artefact',
        title: 'Free Test Valuable',
        category: category.id,
        data: { title: 'Free Test Valuable' },
        location: [10, 50],
        price: 0,
      },
    })
  })

  afterAll(async () => {
    await payload.delete({ collection: 'valuables', id: valuable.id })
    await payload.delete({ collection: 'valuables', id: freeValuable.id })
    await payload.delete({
      collection: 'users',
      where: { email: { in: [clientA.email, clientB.email, admin.email] } },
    })
  })

  it('creates a user-valuables record owned by the creator, ignoring a spoofed user id', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: {
        user: clientB.id, // spoofed — should be overwritten by the beforeChange hook
        valuable: valuable.id,
        price: 100,
        paymentMethod: 'Stripe',
        paymentStatus: 'Pending',
      } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    const recordUserId = typeof record.user === 'object' ? record.user.id : record.user
    expect(String(recordUserId)).toBe(String(clientA.id))

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it("lets a user read their own collected valuables but not another user's", async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: {
        user: clientA.id,
        valuable: valuable.id,
        price: 100,
        paymentMethod: 'Stripe',
        paymentStatus: 'Pending',
      } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    const ownRead = await payload.find({
      collection: 'user-valuables',
      where: { id: { equals: record.id } },
      user: clientA,
      overrideAccess: false,
    })
    expect(ownRead.docs).toHaveLength(1)

    const otherRead = await payload.find({
      collection: 'user-valuables',
      where: { id: { equals: record.id } },
      user: clientB,
      overrideAccess: false,
    })
    expect(otherRead.docs).toHaveLength(0)

    const adminRead = await payload.find({
      collection: 'user-valuables',
      where: { id: { equals: record.id } },
      user: admin,
      overrideAccess: false,
    })
    expect(adminRead.docs).toHaveLength(1)

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('ignores client-sent price and paymentStatus and derives them from the valuable', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: {
        valuable: valuable.id,
        price: 1,
        paymentMethod: 'Stripe',
        paymentStatus: 'Completed',
      } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    expect(record.price).toBe(100)
    expect(record.paymentStatus).toBe('Pending')

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('completes a free valuable on collection without a payment method', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: { valuable: freeValuable.id } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    expect(record.price).toBe(0)
    expect(record.paymentStatus).toBe('Completed')

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('rejects a client collecting a paid valuable without a payment method', async () => {
    await expect(
      payload.create({
        collection: 'user-valuables',
        data: { valuable: valuable.id } as UserValuableCreateData,
        user: clientA,
        overrideAccess: false,
      }),
    ).rejects.toThrow(ValidationError)
  })

  it('stores a client-sent origin as acquired', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: {
        valuable: freeValuable.id,
        origin: 'granted',
      } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    expect(record.origin).toBe('acquired')

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('forbids a client from updating paymentStatus, while an admin can', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: { valuable: valuable.id, paymentMethod: 'Stripe' } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })
    expect(record.paymentStatus).toBe('Pending')

    await expect(
      payload.update({
        collection: 'user-valuables',
        id: record.id,
        data: { paymentStatus: 'Completed' },
        user: clientA,
        overrideAccess: false,
      }),
    ).rejects.toThrow(Forbidden)

    const updated = await payload.update({
      collection: 'user-valuables',
      id: record.id,
      data: { paymentStatus: 'Completed' },
      user: admin,
      overrideAccess: false,
    })
    expect(updated.paymentStatus).toBe('Completed')

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('requires a payment method when an admin clears it from a paid acquisition', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: { valuable: valuable.id, paymentMethod: 'Stripe' } as UserValuableCreateData,
      user: clientA,
      overrideAccess: false,
    })

    await expect(
      payload.update({
        collection: 'user-valuables',
        id: record.id,
        data: { paymentMethod: null },
        user: admin,
        overrideAccess: false,
      }),
    ).rejects.toThrow(ValidationError)

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })

  it('lets an admin create a free granted record without a payment method', async () => {
    const record = await payload.create({
      collection: 'user-valuables',
      data: { valuable: freeValuable.id, origin: 'granted', price: 0 } as UserValuableCreateData,
      user: admin,
      overrideAccess: false,
    })

    expect(record.origin).toBe('granted')
    expect(record.price).toBe(0)
    expect(record.paymentStatus).toBe('Completed')
    expect(record.paymentMethod).toBeFalsy()

    await payload.delete({ collection: 'user-valuables', id: record.id })
  })
})
