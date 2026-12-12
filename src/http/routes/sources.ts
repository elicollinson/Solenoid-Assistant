import { Elysia } from "elysia";
import { getDb, type Db } from "../../db";
import { bearerAuthorized } from "../bearer";
import {
  batchSchema,
  inventorySchema,
  photoSchema,
} from "../../sources/schema";
import {
  changesSince,
  completeInventory,
  importBatch,
  putRecord,
  records,
  sourceStatus,
} from "../../sources/store";
import {
  assetPath,
  candidate,
  candidateStatus,
  stagePhoto,
} from "../../sources/assets";
import { loadRuntimeConfig } from "../../core/config";
import { rawAll, rawRun } from "../../db/raw";
import { loadIngestionOverview } from "../../ingestion";

function authorized(request: Request, kind: "INGEST" | "READ") {
  return bearerAuthorized(request, process.env[`SOURCE_${kind}_TOKEN`]);
}
export function createSourceRoutes(resolveDb: () => Db = getDb) {
  const run =
    (
      kind: "INGEST" | "READ",
      handler: (request: Request, db: Db) => Promise<unknown> | unknown,
    ) =>
    async ({ request }: { request: Request }) => {
      if (!authorized(request, kind))
        return new Response("Unauthorized", { status: 401 });
      try {
        return await handler(request, resolveDb());
      } catch {
        return new Response(
          "Invalid source request or unavailable source data",
          { status: 400 },
        );
      }
    };
  return new Elysia({ name: "routes.sources" })
    .post(
      "/api/sources/batch",
      run("INGEST", async (request, db) => {
        const body = batchSchema.parse(await request.json());
        return { received: await importBatch(body.kind, body.records, db) };
      }),
      { parse: "none" },
    )
    .post(
      "/api/sources/inventory",
      run("INGEST", async (request, db) => {
        const body = inventorySchema.parse(await request.json());
        await completeInventory(body.kind, body.ids, body.from, body.to, db);
        return { ok: true };
      }),
      { parse: "none" },
    )
    .post(
      "/api/sources/photos/register",
      run("INGEST", async (request, db) => {
        const photo = photoSchema.parse(await request.json());
        const status = await candidateStatus(photo.hash, db);
        if (status.status === "accepted") {
          const row = await candidate(photo.hash, db);
          if (!row) return status;
          await putRecord(
            "photos",
            photo.uuid,
            {
              ...photo,
              extension: row.extension,
              classification: JSON.parse(row.classification!),
            },
            photo.date,
            db,
          );
        } else if (
          ["pending", "processing", "failed"].includes(status.status)
        ) {
          await rawRun(db,
            "INSERT INTO source_photo_candidates(id,hash,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET hash=excluded.hash, payload=excluded.payload",
            [photo.uuid, photo.hash, JSON.stringify(photo)]);
        }
        return status;
      }),
      { parse: "none" },
    )
    .post(
      "/api/sources/photos",
      run("INGEST", async (request, db) => {
        const form = await request.formData();
        const photo = JSON.parse(String(form.get("metadata")));
        const file = form.get("image");
        if (!(file instanceof Blob) || file.size > 20 * 1024 * 1024)
          throw new Error("Invalid image");
        return await stagePhoto(photo, new Uint8Array(await file.arrayBuffer()), db);
      }),
      { parse: "none" },
    )
    .get(
      "/api/sources/changes",
      run("READ", async (request, db) => {
        const cursor = Number(
          new URL(request.url).searchParams.get("cursor") ?? 0,
        );
        if (!Number.isSafeInteger(cursor) || cursor < 0)
          throw new Error("Invalid cursor");
        return await changesSince(cursor, db);
      }),
    )
    .get(
      "/api/sources/assets/:hash",
      run("READ", async (request, db) => {
        const hash = new URL(request.url).pathname.split("/").at(-1)!;
        const record = (await records("photos", db)).find(
          (r) => r.payload?.hash === hash,
        );
        if (!record) return new Response("Not found", { status: 404 });
        return new Response(
          Bun.file(assetPath(hash, String(record.payload!.extension))),
          { headers: { "cache-control": "private, no-store" } },
        );
      }),
    )
    .get("/api/source-status", async () => {
      const db = resolveDb();
      let screenerAvailable = true;
      try {
        screenerAvailable = loadRuntimeConfig().modelArmor.enabled;
      } catch {
        screenerAvailable = true;
      }
      const ingestion = await loadIngestionOverview(db, {
        window: "30d",
        screenerAvailable,
      });
      return {
        sources: await sourceStatus(db),
        queue: await rawAll(db,
          "SELECT status,count(*) AS count FROM source_candidates GROUP BY status"),
        ingestion: {
          pending: ingestion.totals.pending + ingestion.totals.scanning,
          flagged: ingestion.totals.flagged,
          failed: ingestion.totals.failed,
          gate: ingestion.gate,
        },
      };
    });
}
