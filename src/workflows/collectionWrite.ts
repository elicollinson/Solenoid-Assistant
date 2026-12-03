import { z } from "zod";
import type { Db } from "../db";
import { defineTool } from "../core/tools";
import { saveExtractedCollectionItem } from "../db/mutations/collections";
import { ClassificationResultSchema, contentCardSchema } from "../prompts";
import { COLLECTIONS } from "../shared/collections";
import { assetPath } from "../sources/assets";
import { photoSchema } from "../sources/schema";
import { record } from "../sources/store";

/**
 * Save one screenshot's discovery to Collections.
 *
 * Only the uuid names the screenshot. Its filename, capture date and path are
 * read from the collected record when they are not passed, so an agent that
 * was shown the screenshot by reference does not have to copy three fields it
 * could get wrong. A caller that already holds them (the code workflow, and an
 * approved deferred save, which replays the original arguments) still passes
 * them.
 */
export function collectionWriteTool(db: Db) {
  return defineTool({
    name: "collections_save_screenshot",
    description:
      "Save a screenshot discovery and its source receipt to Collections. Pass the screenshot's uuid, what it was classified as, the content card sourced for it, and which collection it belongs in. Saving the same screenshot twice changes nothing and answers with the item it was already saved under.",
    kind: "write",
    schema: z.object({
      uuid: z.string().min(1).describe("The screenshot's uuid, exactly as given with the image."),
      filename: z.string().optional().describe("Leave out: read from the collected screenshot."),
      date: z.string().optional().describe("Leave out: read from the collected screenshot."),
      path: z.string().optional().describe("Leave out: read from the collected screenshot."),
      classification: ClassificationResultSchema,
      contentCard: contentCardSchema,
      collection: z.enum(COLLECTIONS).describe("book, movie, tv, game or music."),
    }),
    execute: (input) => {
      const { filename, date, path, ...rest } = input;
      if (filename !== undefined && date !== undefined && path !== undefined) {
        return saveExtractedCollectionItem(db, { ...rest, filename, date, path });
      }
      const row = record("photos", input.uuid, db);
      const photo = row?.payload ? photoSchema.safeParse(row.payload) : undefined;
      if (!row?.payload || !photo?.success) {
        throw new Error(
          `There is no collected screenshot with uuid ${input.uuid}. Use the uuid given with the image, exactly.`,
        );
      }
      return saveExtractedCollectionItem(db, {
        ...rest,
        filename: filename ?? photo.data.filename,
        date: date ?? photo.data.date,
        path: path ?? assetPath(photo.data.hash, String(row.payload.extension)),
      });
    },
  });
}
