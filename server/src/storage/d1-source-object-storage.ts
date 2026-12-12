import {
  SourceObjectNotFoundError,
  sourceBytesToArrayBuffer,
  type SourceObjectStorage
} from "./source-object-storage.js";

type D1Result = { success: boolean; meta: { changes?: number } };
type D1Statement = {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<{ results: T[] }>;
  run(): Promise<D1Result>;
};
export interface D1ObjectDatabase {
  prepare(sql: string): D1Statement;
}

type ObjectMetadata = {
  content_type: string | null;
  size_bytes: number;
  chunk_count: number;
  custom_metadata: string | null;
};
type ObjectChunk = { chunk_index: number; data: string };

// Base64 keeps binary source text portable across D1's SQLite bindings.
// 48 KiB chunks remain comfortably below per-row/query limits.
const CHUNK_BYTES = 48 * 1024;

export class D1SourceObjectStorage implements SourceObjectStorage {
  constructor(private readonly database: D1ObjectDatabase) {}

  async putObject(input: {
    key: string;
    bytes: Uint8Array | ArrayBuffer | Blob;
    contentType?: string;
    metadata?: Record<string, string>;
  }): Promise<{ key: string; sizeBytes: number }> {
    const buffer = await sourceBytesToArrayBuffer(input.bytes);
    const bytes = new Uint8Array(buffer);
    const chunks: string[] = [];
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      chunks.push(encodeBase64(bytes.subarray(offset, offset + CHUNK_BYTES)));
    }
    // Replace any previous object with the same opaque key.
    await this.database.prepare("DELETE FROM source_object_chunks WHERE object_key = ?").bind(input.key).run();
    await this.database.prepare("DELETE FROM source_objects WHERE object_key = ?").bind(input.key).run();
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        await this.database
          .prepare("INSERT INTO source_object_chunks (object_key, chunk_index, data) VALUES (?, ?, ?)")
          .bind(input.key, index, chunks[index])
          .run();
      }
      await this.database
        .prepare("INSERT INTO source_objects (object_key, content_type, size_bytes, chunk_count, custom_metadata) VALUES (?, ?, ?, ?, ?)")
        .bind(
          input.key,
          input.contentType ?? null,
          bytes.byteLength,
          chunks.length,
          input.metadata ? JSON.stringify(input.metadata) : null
        )
        .run();
    } catch (error) {
      await this.database.prepare("DELETE FROM source_object_chunks WHERE object_key = ?").bind(input.key).run();
      await this.database.prepare("DELETE FROM source_objects WHERE object_key = ?").bind(input.key).run();
      throw error;
    }
    return { key: input.key, sizeBytes: bytes.byteLength };
  }

  async getObject(key: string): Promise<{
    bytes: ArrayBuffer;
    contentType?: string;
    sizeBytes?: number;
  }> {
    const metadata = await this.readMetadata(key);
    if (!metadata) throw new SourceObjectNotFoundError(key);
    const rows = await this.database
      .prepare("SELECT chunk_index, data FROM source_object_chunks WHERE object_key = ? ORDER BY chunk_index")
      .bind(key)
      .all<ObjectChunk>();
    if (rows.results.length !== metadata.chunk_count) {
      throw new Error("Stored source object is incomplete.");
    }
    const output = new Uint8Array(metadata.size_bytes);
    let offset = 0;
    for (let index = 0; index < rows.results.length; index += 1) {
      const row = rows.results[index];
      if (row.chunk_index !== index) throw new Error("Stored source object chunks are out of order.");
      const chunk = decodeBase64(row.data);
      output.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (offset !== metadata.size_bytes) throw new Error("Stored source object size does not match metadata.");
    return {
      bytes: output.buffer,
      ...(metadata.content_type ? { contentType: metadata.content_type } : {}),
      sizeBytes: metadata.size_bytes
    };
  }

  async headObject(key: string): Promise<{
    exists: boolean;
    contentType?: string;
    sizeBytes?: number;
  }> {
    const metadata = await this.readMetadata(key);
    if (!metadata) return { exists: false };
    return {
      exists: true,
      ...(metadata.content_type ? { contentType: metadata.content_type } : {}),
      sizeBytes: metadata.size_bytes
    };
  }

  async deleteObject(key: string): Promise<{ deleted: boolean }> {
    const metadata = await this.readMetadata(key);
    await this.database.prepare("DELETE FROM source_object_chunks WHERE object_key = ?").bind(key).run();
    await this.database.prepare("DELETE FROM source_objects WHERE object_key = ?").bind(key).run();
    return { deleted: Boolean(metadata) };
  }

  private readMetadata(key: string): Promise<ObjectMetadata | null> {
    return this.database
      .prepare("SELECT content_type, size_bytes, chunk_count, custom_metadata FROM source_objects WHERE object_key = ?")
      .bind(key)
      .first<ObjectMetadata>();
  }
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
