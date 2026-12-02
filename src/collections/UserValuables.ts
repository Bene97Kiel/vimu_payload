import type { CollectionConfig, SelectFieldSingleValidation } from 'payload'

import { isAdminField } from '../access/roles'

// A paid acquisition needs a payment method; grants are free and need none.
const requiresPaymentMethodForPaidAcquisition: SelectFieldSingleValidation = (
  value,
  { siblingData },
) => {
  const { origin, price } = siblingData as { origin?: string; price?: number }
  if (origin === 'acquired' && price !== undefined && price > 0 && !value) {
    return 'A payment method is required for a paid acquisition.'
  }
  return true
}

export const UserValuables: CollectionConfig = {
  slug: 'user-valuables',
  admin: {
    useAsTitle: 'id',
  },
  timestamps: true,
  access: {
    read: ({ req: { user } }) => {
      if (!user) return false
      if (user.role === 'admin') return true
      return { user: { equals: user.id } }
    },
    create: ({ req: { user } }) => Boolean(user),
    update: ({ req: { user } }) => Boolean(user && user.role === 'admin'),
    delete: ({ req: { user } }) => Boolean(user && user.role === 'admin'),
  },
  fields: [
    {
      name: 'user',
      type: 'relationship',
      relationTo: 'users',
      required: true,
    },
    {
      name: 'valuable',
      type: 'relationship',
      relationTo: 'valuables',
      required: true,
    },
    {
      name: 'origin',
      type: 'select',
      required: true,
      admin: {
        description: 'Set by the server: acquired when collected, granted for a Provider Grant.',
      },
      access: {
        create: isAdminField,
        update: isAdminField,
      },
      options: [
        { label: 'Acquired', value: 'acquired' },
        { label: 'Granted', value: 'granted' },
      ],
    },
    {
      name: 'price',
      type: 'number',
      required: true,
      access: {
        create: isAdminField,
        update: isAdminField,
      },
    },
    {
      name: 'paymentMethod',
      type: 'select',
      validate: requiresPaymentMethodForPaidAcquisition,
      options: [
        { label: 'Stripe', value: 'Stripe' },
        { label: 'Paypal', value: 'Paypal' },
      ],
    },
    {
      name: 'paymentStatus',
      type: 'select',
      required: true,
      access: {
        create: isAdminField,
        update: isAdminField,
      },
      options: [
        { label: 'Pending', value: 'Pending' },
        { label: 'Completed', value: 'Completed' },
        { label: 'Failed', value: 'Failed' },
      ],
    },
  ],
  hooks: {
    beforeValidate: [
      async ({ req, data, operation }) => {
        if (operation !== 'create' || !data) return data

        data.origin ??= 'acquired'

        if (data.price === undefined && data.valuable) {
          const valuableId = typeof data.valuable === 'object' ? data.valuable.id : data.valuable
          const valuable = await req.payload.findByID({
            collection: 'valuables',
            id: valuableId,
            depth: 0,
            req,
          })
          data.price = valuable.price
        }

        data.paymentStatus ??= data.price === 0 ? 'Completed' : 'Pending'
        return data
      },
    ],
    beforeChange: [
      ({ req, data, operation }) => {
        if (operation === 'create' && req.user) {
          data.user = req.user.id
        }
        return data
      },
    ],
  },
}
