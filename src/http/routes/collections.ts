import { Elysia, t } from "elysia";
import { getDb, type Db } from "../../db";
import { loadCollections } from "../../db/queries/collections";
import { editCollectionItem } from "../../db/mutations/collections";
import { COLLECTIONS } from "../../shared/collections";
import { assetPath, candidate } from "../../sources/assets";
import { eq } from "drizzle-orm";
import { collectionSources } from "../../db/schema";
import { collectedPhoto } from "../../workflows/v2/references";

export function createCollectionRoutes(resolveDb: () => Db = getDb) {
  return new Elysia({ name: "routes.collections" })
    .get("/api/collections", async ({ query }) => await loadCollections(resolveDb(), query), {
      query: t.Object({
        collection: t.Optional(t.Union(COLLECTIONS.map((value) => t.Literal(value)))),
        q: t.Optional(t.String({ maxLength: 500 })), archived: t.Optional(t.Boolean()),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
        offset: t.Optional(t.Integer({ minimum: 0 })),
      }),
    })
    .get("/api/collections/export", async () => {
      const db = resolveDb();
      // A single read transaction gives a consistent export.
      const data = await db.transaction(async (tx) => {
        const first = await loadCollections(tx as unknown as Db);
        return await loadCollections(tx as unknown as Db, { limit: Math.max(1, first.total) });
      });
      return new Response(JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), ...data }, null, 2), {
        headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="solenoid-collections.json"' },
      });
    })
    .patch("/api/collections/:id", async ({ params, body, set }) => {
      if (body.name !== undefined && !body.name.trim()) { set.status = 422; return { error: "An item needs a name" }; }
      if (!await editCollectionItem(resolveDb(), params.id, body)) { set.status = 404; return { error: "Collection item not found" }; }
      return { ok: true };
    }, { body: t.Object({
      name: t.Optional(t.String({ minLength: 1, maxLength: 1000 })),
      description: t.Optional(t.String({ maxLength: 20000 })), notes: t.Optional(t.String({ maxLength: 20000 })), archived: t.Optional(t.Boolean()),
    }) })
    .get("/api/collections/sources/:id/image", async ({ params }) => {
      const db = resolveDb();
      const [source] = await db.select().from(collectionSources).where(eq(collectionSources.id, params.id)).limit(1);
      if (!source?.assetHash || !/^[a-f0-9]{64}$/.test(source.assetHash)) return new Response("Screenshot unavailable", { status: 404 });
      const row = await candidate(source.assetHash, db);
      if (!row || row.status !== "accepted") return new Response("Screenshot unavailable", { status: 404 });
      const file = Bun.file(assetPath(row.hash, row.extension));
      if (!await file.exists()) return new Response("Screenshot unavailable", { status: 404 });
      return new Response(file, { headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
    })
    // A collected screenshot by its Photos uuid: what a workflow's subagent was
    // given by reference, for the run view. Only screenshots the collector kept.
    .get("/api/photos/:uuid/image", async ({ params }) => {
      const photo = await collectedPhoto(resolveDb(), params.uuid);
      if (!photo || !/^\.(png|jpg|webp|heic)$/.test(photo.extension)) return new Response("Screenshot unavailable", { status: 404 });
      const file = Bun.file(assetPath(photo.hash, photo.extension));
      if (!await file.exists()) return new Response("Screenshot unavailable", { status: 404 });
      return new Response(file, { headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" } });
    });
}
