import type { CollectionConfig, Field } from 'payload'

import { canReadPrivateScanFields } from '../access/scans'
import { commitEndpoint, uploadUrlEndpoint } from '../lib/scanUploads'
import { publicFileUrl } from '../lib/storage'

const keyField: Field = {
  name: 'key',
  type: 'text',
  admin: { description: 'Object key in the store.' },
}

const sizeField: Field = {
  name: 'size',
  type: 'number',
  admin: { description: 'Bytes.' },
}

const trianglesField: Field = { name: 'triangles', type: 'number' }

/**
 * Public URL of a live file in `vimu-public`, built from its key on every read
 * (`S3_PUBLIC_BASE_URL`), never stored. The app (#35) and the game API (#39)
 * read it from here.
 */
const urlField: Field = {
  name: 'url',
  type: 'text',
  virtual: true,
  admin: { readOnly: true, description: 'Public URL on the files address.' },
  hooks: {
    afterRead: [({ siblingData }) => (siblingData?.key ? publicFileUrl(siblingData.key) : null)],
  },
}

const messagesField = (name: string, extra: Field[] = []): Field => ({
  name,
  type: 'array',
  fields: [{ name: 'message', type: 'text', required: true }, ...extra],
})

/**
 * The 3D capture of a Valuable (see GLOSSARY.md). A plain collection, not an
 * upload collection (ADR 0002): files are keyed by Scan id, staged in
 * `incoming/` and switched live by the worker, so nothing here is written
 * through the generic REST API. The server writes Scans with the Local API and
 * `overrideAccess`: the upload endpoints below (sign and commit) and the worker.
 *
 * Read access: everyone may read the live Preview and Poster; the Game asset,
 * Source and pending upload are for admins and the Valuable's Provider only.
 */
export const Scans: CollectionConfig = {
  slug: 'scans',
  timestamps: true,
  admin: {
    useAsTitle: 'id',
    defaultColumns: ['valuable', 'pending.state', 'updatedAt'],
    description:
      'One Scan per Valuable. Written only by the server: the upload endpoints and the processing worker.',
    hidden: ({ user }) => user?.role !== 'admin' && user?.role !== 'provider',
  },
  access: {
    // Public, like Valuables (the app shows Previews and Posters to everyone).
    // A logged-in Provider is scoped to the Scans of their own Valuables.
    read: ({ req: { user } }) => {
      if (!user || user.role !== 'provider') return true
      return { 'valuable.provider.user': { equals: user.id } }
    },
    create: () => false,
    update: () => false,
    delete: () => false,
  },
  // POST /api/scans/upload-url and /api/scans/commit (scan-storage-spec §3.4).
  endpoints: [uploadUrlEndpoint, commitEndpoint],
  fields: [
    {
      name: 'valuable',
      type: 'relationship',
      relationTo: 'valuables',
      required: true,
      unique: true,
      index: true,
    },
    {
      name: 'gameAsset',
      label: 'Game asset',
      type: 'group',
      access: { read: canReadPrivateScanFields },
      fields: [
        keyField,
        sizeField,
        { name: 'sha256', type: 'text' },
        trianglesField,
        {
          name: 'textures',
          type: 'array',
          admin: { description: 'Size of each texture, in pixels.' },
          fields: [
            { name: 'width', type: 'number', required: true },
            { name: 'height', type: 'number', required: true },
          ],
        },
        messagesField('warnings'),
      ],
    },
    {
      name: 'source',
      type: 'group',
      access: { read: canReadPrivateScanFields },
      fields: [
        keyField,
        sizeField,
        { name: 'filename', type: 'text', admin: { description: 'Original filename.' } },
      ],
    },
    {
      name: 'preview',
      type: 'group',
      fields: [
        keyField,
        urlField,
        sizeField,
        trianglesField,
        { name: 'replacedByAdmin', type: 'checkbox', defaultValue: false },
      ],
    },
    {
      name: 'poster',
      type: 'group',
      fields: [keyField, urlField],
    },
    {
      name: 'pending',
      label: 'Pending upload',
      type: 'group',
      access: { read: canReadPrivateScanFields },
      fields: [
        { name: 'uploadId', type: 'text' },
        {
          name: 'rendition',
          type: 'select',
          options: [
            { label: 'Game asset', value: 'game-asset' },
            { label: 'Source', value: 'source' },
            { label: 'Preview', value: 'preview' },
          ],
        },
        {
          name: 'state',
          type: 'select',
          index: true,
          options: [
            { label: 'Queued', value: 'queued' },
            { label: 'Processing', value: 'processing' },
            { label: 'Failed', value: 'failed' },
          ],
        },
        { name: 'step', type: 'text' },
        { name: 'startedAt', type: 'date' },
        messagesField('warnings'),
        // The spec's `errors[]`. Not named `errors`: that path is reserved in mongoose documents.
        messagesField('problems', [{ name: 'hint', type: 'text' }]),
      ],
    },
  ],
}
