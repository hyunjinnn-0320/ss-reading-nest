import { describe, expect, it } from "vitest";
import { D1SourceObjectStorage, type D1ObjectDatabase } from "./d1-source-object-storage.js";

class FakeD1 implements D1ObjectDatabase {
  metadata = new Map<string, { content_type: string | null; size_bytes: number; chunk_count: number; custom_metadata: string | null }>();
  chunks = new Map<string, Map<number, string>>();

  prepare(sql: string) {
    const db = this;
    let values: unknown[] = [];
    return {
      bind(...next: unknown[]) { values = next; return this; },
      async first<T>() {
        if (sql.includes("FROM source_objects")) return (db.metadata.get(String(values[0])) ?? null) as T | null;
        return null;
      },
      async all<T>() {
        const entries = [...(db.chunks.get(String(values[0])) ?? new Map()).entries()]
          .sort(([a], [b]) => a - b)
          .map(([chunk_index, data]) => ({ chunk_index, data })) as T[];
        return { results: entries };
      },
      async run() {
        const key = String(values[0]);
        if (sql.startsWith("DELETE FROM source_object_chunks")) db.chunks.delete(key);
        else if (sql.startsWith("DELETE FROM source_objects")) db.metadata.delete(key);
        else if (sql.startsWith("INSERT INTO source_object_chunks")) {
          const index = Number(values[1]);
          const map = db.chunks.get(key) ?? new Map<number, string>();
          map.set(index, String(values[2]));
          db.chunks.set(key, map);
        } else if (sql.startsWith("INSERT INTO source_objects")) {
          db.metadata.set(key, {
            content_type: values[1] as string | null,
            size_bytes: Number(values[2]),
            chunk_count: Number(values[3]),
            custom_metadata: values[4] as string | null
          });
        }
        return { success: true, meta: { changes: 1 } };
      }
    };
  }
}

describe("D1SourceObjectStorage", () => {
  it("round-trips text, metadata, and content type", async () => {
    const storage = new D1SourceObjectStorage(new FakeD1());
    const bytes = new TextEncoder().encode("第一段\n\n第二段");
    await expect(storage.putObject({
      key: "private/sources/source-1/source.txt",
      bytes,
      contentType: "text/plain;charset=utf-8",
      metadata: { owner: "private" }
    })).resolves.toMatchObject({ sizeBytes: bytes.byteLength });

    const restored = await storage.getObject("private/sources/source-1/source.txt");
    expect(new TextDecoder().decode(restored.bytes)).toBe("第一段\n\n第二段");
    expect(restored.contentType).toBe("text/plain;charset=utf-8");
    expect(await storage.headObject("private/sources/source-1/source.txt")).toMatchObject({
      exists: true,
      sizeBytes: bytes.byteLength
    });
  });

  it("splits large objects into ordered chunks and restores the exact bytes", async () => {
    const storage = new D1SourceObjectStorage(new FakeD1());
    const bytes = new Uint8Array(130_000);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = index % 251;
    await storage.putObject({ key: "large", bytes });
    const restored = new Uint8Array((await storage.getObject("large")).bytes);
    expect(restored).toEqual(bytes);
  });

  it("reports missing objects and deletes stored data", async () => {
    const storage = new D1SourceObjectStorage(new FakeD1());
    expect(await storage.headObject("missing")).toEqual({ exists: false });
    await expect(storage.getObject("missing")).rejects.toThrow("Source object not found");
    await storage.putObject({ key: "one", bytes: new TextEncoder().encode("x") });
    expect(await storage.deleteObject("one")).toEqual({ deleted: true });
    expect(await storage.headObject("one")).toEqual({ exists: false });
  });
});
