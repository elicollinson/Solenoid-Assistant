// What a reference resolves to here.
//
// One resolver per kind. The engine resolves a child's references when it
// starts, before any model call, and puts the content in its opening message;
// nothing here is a tool, and no agent can ask for content by id.
//
//   photo             a collected screenshot, as the image the model is sent
//   scratch           text a parent wrote (reference_create)
//   subagent_output   a finished child's answer
//
// `message_range` and `memory` arrive with the workflows that read them.
import { readFile } from "node:fs/promises";
import {
  ReferenceRegistry,
  ReferenceResolutionError,
  SCRATCH_KIND,
  SUBAGENT_OUTPUT_KIND,
  describeReference,
  scratchResolver,
  subagentOutputResolver,
  type QueueStore,
  type Reference,
  type Resolved,
  type ResolverRegistration,
  type ScratchStore,
} from "@elicollinson/solenoid-engine";
import type { Db } from "../../db";
import { resolveAsset } from "../../sources/assets";
import { photoSchema } from "../../sources/schema";
import { record } from "../../sources/store";
import { visionImage } from "../../utils/visionImage";

export const PHOTO_KIND = "photo";

/** The largest original a screenshot reference may name. The collector's own limit. */
export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".heic": "image/heic",
};

/** A collected screenshot, as the source store holds it. */
export function collectedPhoto(db: Db, uuid: string) {
  const row = record("photos", uuid, db);
  if (!row?.payload) return undefined;
  const photo = photoSchema.safeParse(row.payload);
  if (!photo.success) return undefined;
  return { ...photo.data, extension: String(row.payload.extension ?? "") };
}

/**
 * A screenshot the collector kept.
 *
 * The reference's id is the Photos uuid and its version the hash of the
 * original bytes, so a screenshot replaced under the same uuid is a different
 * thing and says so. What the model receives is the image shrunk the way every
 * vision call here shrinks it (../../utils/visionImage.ts); the hash and size
 * reported are the original's.
 *
 * Not private: only screenshots that passed classification are kept as source
 * records, and those are retained on purpose.
 */
export function photoResolver(db: Db): ResolverRegistration {
  const missing = (ref: Reference) =>
    new ReferenceResolutionError(
      "missing",
      ref,
      `${describeReference(ref)} is not in the collected screenshots any more`,
    );
  return {
    media: ["image"],
    exists: (ref) => collectedPhoto(db, ref.id) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const photo = collectedPhoto(db, ref.id);
      if (!photo) throw missing(ref);
      let bytes: Buffer;
      try {
        bytes = await readFile(await resolveAsset(photo.hash, photo.extension));
      } catch (error) {
        throw new ReferenceResolutionError(
          "missing",
          ref,
          `The image for ${describeReference(ref)} could not be read: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (bytes.length > MAX_PHOTO_BYTES) {
        throw new ReferenceResolutionError(
          "too_large",
          ref,
          `${describeReference(ref)} is ${bytes.length} bytes; a screenshot may be at most ${MAX_PHOTO_BYTES}`,
        );
      }
      const image = await visionImage(bytes, MIME[photo.extension] ?? "image/jpeg");
      return {
        mediaType: image.mimeType,
        bytes: Buffer.from(image.data, "base64"),
        // What the save tool needs to name this screenshot, as text beside the image.
        text: `Screenshot uuid: ${photo.uuid}\nFilename: ${photo.filename}\nCaptured: ${photo.date}`,
        hash: photo.hash,
        size: bytes.length,
        private: false,
        label: photo.filename,
      };
    },
  };
}

/** Every resolver this app has, over one database. */
export function createReferences(db: Db, stores: { queue: QueueStore; scratch: ScratchStore }): ReferenceRegistry {
  return new ReferenceRegistry()
    .register(PHOTO_KIND, photoResolver(db))
    .register(SCRATCH_KIND, scratchResolver(stores.scratch))
    .register(SUBAGENT_OUTPUT_KIND, subagentOutputResolver(stores.queue));
}
