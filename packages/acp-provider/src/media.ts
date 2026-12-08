/** @module dsh-acp-provider/media */

import { longEdgeDimensions } from '@deepseek-ai/dsh-attachment'
import type {
  AttachmentStore,
  ImageAttachmentRef,
  ImageRequestTarget,
} from '@deepseek-ai/dsh-attachment'
import type { ImageAttachmentAccess } from '@deepseek-ai/dsh-llm'

const REQUEST_IMAGE_LONG_EDGE = 2048
const REQUEST_IMAGE_MAX_BYTES = 10 * 1024 * 1024

/**
 * One image budget shared by prompt images and MCP tool-result images.
 * @param ref - the attachment whose long edge and bytes are capped.
 * @returns the target for {@link AttachmentStore.readImageRequest}.
 */
export function imageRequestTarget(
  ref: Pick<ImageAttachmentRef, 'width' | 'height'>,
): ImageRequestTarget {
  return {
    ...longEdgeDimensions(ref.width, ref.height, REQUEST_IMAGE_LONG_EDGE),
    maxBytes: REQUEST_IMAGE_MAX_BYTES,
  }
}

/**
 * @param attachments - the live attachment store.
 * @param ref - the attachment to locate on the host filesystem.
 * @returns the read-only host path the model-facing handle text may name.
 */
export function imageAccess(
  attachments: AttachmentStore,
  ref: ImageAttachmentRef,
): ImageAttachmentAccess | undefined {
  const hostPath = attachments.imageHostPath(ref)
  return hostPath === undefined ? undefined : { readonlyPath: hostPath }
}
