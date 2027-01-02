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
//   message_range     part of one iMessage conversation, as text (private)
//   email_thread      part of one synced email thread, as text (private)
//   memory_group      a set of related memories to synthesize, as JSON (private)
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
import { DEFAULT_OKF_ROOT } from "../../okf/bundle";
import {
  MESSAGE_RANGE_KIND,
  parseRangeId,
  rangeHash,
  rangeMessages,
  renderRange,
  type ReadMessages,
} from "../../tools/conversations";
import {
  EMAIL_THREAD_KIND,
  emailRangeHash,
  emailRangeMessages,
  parseEmailRangeId,
  renderEmailRange,
} from "../../tools/emailThreads";
import { readAllTrustedMessageWindow } from "../../tools/imessage";
import {
  PIPE_BATCH_KIND,
  PIPE_ITEM_KIND,
  loadPipeBatchForRef,
  loadPipeItemForRef,
  parsePipeBatchId,
  pipeBatchHash,
  renderPipeBatchText,
  renderPipeItemText,
} from "../../tools/pipes";
import { MEMORY_GROUP_KIND, type ReflectionDeps } from "../../tools/reflection";
import { visionImage } from "../../utils/visionImage";
import { loadMemories, parseGroupRefId, prepareGroup } from "../dream";
import { canonicalBundleRoot } from "../../okf/bundle";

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
export async function collectedPhoto(db: Db, uuid: string) {
  const row = await record("photos", uuid, db);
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
    exists: async (ref) => (await collectedPhoto(db, ref.id)) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const photo = await collectedPhoto(db, ref.id);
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

/**
 * Part of one conversation, as the lines the subagent reads.
 *
 * Private: these are other people's messages, so the subagent that takes one
 * makes no trace spans and what it leaves behind is marked private.
 */
export function messageRangeResolver(read: ReadMessages = readAllTrustedMessageWindow): ResolverRegistration {
  const find = async (ref: Reference) => {
    const range = parseRangeId(ref.id);
    const messages = range ? await rangeMessages(read, range) : [];
    return range && messages.length ? { range, messages } : undefined;
  };
  return {
    media: ["text"],
    exists: async (ref) => (await find(ref)) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const found = await find(ref);
      if (!found) {
        throw new ReferenceResolutionError("missing", ref, `${describeReference(ref)} has no messages in the collected store any more`);
      }
      const text = renderRange(found.range, found.messages);
      return {
        mediaType: "text/plain",
        text,
        hash: rangeHash(found.messages),
        size: text.length,
        private: true,
        label: `conversation · ${found.messages.length} messages`,
      };
    },
  };
}

/** The most text one synthesis is given. */
export const MAX_MEMORY_GROUP_CHARS = 32_000;

/**
 * A group of related memories, as the JSON the synthesis is written from. The
 * group's id travels in the text, because the save tool is told which group it
 * is saving by the subagent.
 */
export function memoryGroupResolver(root: string): ResolverRegistration {
  const find = async (ref: Reference) => {
    const ids = parseGroupRefId(ref.id);
    if (!ids) return undefined;
    const prepared = prepareGroup(await loadMemories(root), ids);
    return prepared.status === "ready" ? prepared.group : undefined;
  };
  return {
    media: ["text"],
    exists: async (ref) => (await find(ref)) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const group = await find(ref);
      if (!group) {
        throw new ReferenceResolutionError("missing", ref, `${describeReference(ref)} can no longer be synthesized: a memory changed, or its overview is already current`);
      }
      const text = JSON.stringify({
        group: ref.id,
        requestedOverview: group.title,
        sources: group.sources.map(({ id, title, body }) => ({ id, title, body })),
      });
      if (text.length > MAX_MEMORY_GROUP_CHARS) {
        throw new ReferenceResolutionError("too_large", ref, `${describeReference(ref)} is ${text.length} characters; a group may be at most ${MAX_MEMORY_GROUP_CHARS}`);
      }
      return { mediaType: "application/json", text, hash: group.evidenceKey, size: text.length, private: true, label: group.title };
    },
  };
}

/**
 * Part of one synced email thread, as text for an extraction subagent.
 *
 * Private: emails are third-party content, so subagents holding one suppress
 * trace spans and mark output private.
 */
export function emailThreadResolver(db: Db): ResolverRegistration {
  const find = async (ref: Reference) => {
    const range = parseEmailRangeId(ref.id);
    const messages = range ? await emailRangeMessages(db, range) : [];
    return range && messages.length ? { range, messages } : undefined;
  };
  return {
    media: ["text"],
    exists: async (ref) => (await find(ref)) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const found = await find(ref);
      if (!found) {
        throw new ReferenceResolutionError("missing", ref, `${describeReference(ref)} has no emails in the synced store any more`);
      }
      const text = renderEmailRange(found.range, found.messages);
      const subject = found.messages.find((m) => m.subject)?.subject;
      return {
        mediaType: "text/plain",
        text,
        hash: emailRangeHash(found.messages),
        size: text.length,
        private: true,
        label: subject ? `email · ${subject.slice(0, 60)}` : `email thread · ${found.messages.length} messages`,
      };
    },
  };
}

/** One clean, pre-screened item from an ingestion pipe (`pipe_items`), resolved as text. */
export function pipeItemResolver(db: Db): ResolverRegistration {
  return {
    media: ["text"],
    exists: async (ref) => (await loadPipeItemForRef(db, ref.id)) !== null,
    resolve: async (ref): Promise<Resolved> => {
      const row = await loadPipeItemForRef(db, ref.id);
      if (!row) {
        throw new ReferenceResolutionError(
          "missing",
          ref,
          `${describeReference(ref)} is no longer in pipe_items`,
        );
      }
      const text = renderPipeItemText(row);
      return {
        mediaType: "text/plain",
        text,
        hash: row.contentHash,
        size: Buffer.byteLength(text, "utf8"),
        private: false,
        label: `${row.pipeSlug} · ${row.title.slice(0, 60)}`,
      };
    },
  };
}

/** A compact headline/stub batch of `pipe_items` for Stage 1 coarse triage. */
export function pipeBatchResolver(db: Db): ResolverRegistration {
  const find = async (ref: Reference) => {
    const ids = parsePipeBatchId(ref.id);
    if (!ids) return undefined;
    const rows = await loadPipeBatchForRef(db, ids);
    return rows.length > 0 ? rows : undefined;
  };
  return {
    media: ["text"],
    exists: async (ref) => (await find(ref)) !== undefined,
    resolve: async (ref): Promise<Resolved> => {
      const rows = await find(ref);
      if (!rows) {
        throw new ReferenceResolutionError(
          "missing",
          ref,
          `${describeReference(ref)} has no items in pipe_items any more`,
        );
      }
      const text = renderPipeBatchText(rows);
      return {
        mediaType: "text/plain",
        text,
        hash: pipeBatchHash(rows),
        size: Buffer.byteLength(text, "utf8"),
        private: false,
        label: `pipe batch · ${rows.length} items`,
      };
    },
  };
}

/** Every resolver this app has, over one database. */
export function createReferences(
  db: Db,
  stores: { queue: QueueStore; scratch: ScratchStore },
  sources: { messages?: ReadMessages; reflection?: ReflectionDeps } = {},
): ReferenceRegistry {
  return new ReferenceRegistry()
    .register(PHOTO_KIND, photoResolver(db))
    .register(MESSAGE_RANGE_KIND, messageRangeResolver(sources.messages))
    .register(EMAIL_THREAD_KIND, emailThreadResolver(db))
    .register(PIPE_ITEM_KIND, pipeItemResolver(db))
    .register(PIPE_BATCH_KIND, pipeBatchResolver(db))
    .register(MEMORY_GROUP_KIND, memoryGroupResolver(canonicalBundleRoot(sources.reflection?.root ?? DEFAULT_OKF_ROOT)))
    .register(SCRATCH_KIND, scratchResolver(stores.scratch))
    .register(SUBAGENT_OUTPUT_KIND, subagentOutputResolver(stores.queue));
}
