import { createWriteStream } from 'fs';
import { mkdir, appendFile, unlink } from 'fs/promises';
import { join, extname, basename } from 'path';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import pLimit from 'p-limit';
import { SingleBar, Presets } from 'cli-progress';
import type { AssetResponseDto } from '@immich/sdk';
import { configureClient, enumerateAssets, normalizeServerUrl } from './client.js';
import { writeImageMetadata, writeVideoMetadata } from './metadata.js';
import { ManifestAccumulator } from './manifest.js';
import type { UserContext, RunConfig, PreviewSize, AssetRecord } from './types.js';

function buildOutputPath(
  userDir: string,
  fileName: string,
  assetId: string,
  usedNames: Set<string>,
): string {
  const ext = extname(fileName);
  const base = basename(fileName, ext);

  const candidate = join(userDir, fileName);
  if (!usedNames.has(candidate)) {
    usedNames.add(candidate);
    return candidate;
  }

  // Collision — try appending short asset ID
  const shortId = assetId.slice(0, 8);
  const withId = join(userDir, `${base}_${shortId}${ext}`);
  if (!usedNames.has(withId)) {
    usedNames.add(withId);
    return withId;
  }

  // Still colliding — fall back to counter
  for (let i = 2; ; i++) {
    const withCounter = join(userDir, `${base}_${shortId}_${i}${ext}`);
    if (!usedNames.has(withCounter)) {
      usedNames.add(withCounter);
      return withCounter;
    }
  }
}

/**
 * Download a URL to a local file path. Returns the response Content-Type.
 */
async function downloadUrl(url: string, apiKey: string, destPath: string): Promise<string> {
  const resp = await fetch(url, { headers: { 'x-api-key': apiKey } });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} ${resp.statusText} from ${url}`);
  }
  if (!resp.body) {
    throw new Error('No response body');
  }
  const contentType = resp.headers.get('content-type') ?? 'application/octet-stream';
  const dest = createWriteStream(destPath);
  await pipeline(Readable.fromWeb(resp.body as Parameters<typeof Readable.fromWeb>[0]), dest);
  return contentType;
}

async function processAsset(
  asset: AssetResponseDto,
  userCtx: UserContext,
  config: RunConfig,
  userDir: string,
  usedNames: Set<string>,
  skippedLogPath: string,
): Promise<AssetRecord> {
  const baseUrl = normalizeServerUrl(config.serverUrl);
  const apiKey = userCtx.apiKey;
  const record: AssetRecord = {
    assetId: asset.id,
    userId: userCtx.userId,
    username: userCtx.username,
    originalFileName: asset.originalFileName,
    outputPath: null,
    status: 'skipped',
    previewSize: null,
    metadataWritten: false,
  };

  try {
    if (asset.type === 'IMAGE') {
      const size: PreviewSize = config.previewSize ?? 'preview';
      const url = `${baseUrl}/api/assets/${asset.id}/thumbnail?size=${size}`;

      // Determine output extension from original name but override with correct image ext.
      // Preview downloads are JPEG or WebP; detect from Content-Type after download.
      const origBase = basename(asset.originalFileName, extname(asset.originalFileName));
      // Allocate a temporary path with .jpg; we may rename if server returns WebP.
      const destPath = buildOutputPath(userDir, `${origBase}.jpg`, asset.id, usedNames);

      let contentType: string;
      try {
        contentType = await downloadUrl(url, apiKey, destPath);
      } catch (dlErr) {
        await tryUnlink(destPath);
        throw dlErr;
      }

      // If server returned WebP, rename the file accordingly
      const finalPath = await maybeRenameForContentType(destPath, contentType, usedNames);

      record.outputPath = finalPath;
      record.status = 'downloaded';
      record.previewSize = size;

      try {
        await writeImageMetadata(finalPath, asset);
        record.metadataWritten = true;
      } catch (metaErr) {
        record.error = `metadata: ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`;
      }
    } else if (asset.type === 'VIDEO') {
      const url = `${baseUrl}/api/assets/${asset.id}/video/playback`;
      const fileName = basename(asset.originalFileName, extname(asset.originalFileName)) + '.mp4';
      const destPath = buildOutputPath(userDir, fileName, asset.id, usedNames);

      try {
        await downloadUrl(url, apiKey, destPath);
      } catch (dlErr) {
        await tryUnlink(destPath);
        throw dlErr;
      }

      record.outputPath = destPath;
      record.status = 'downloaded';
      record.previewSize = 'video';

      try {
        await writeVideoMetadata(destPath, asset);
        record.metadataWritten = true;
      } catch (metaErr) {
        record.error = `metadata: ${metaErr instanceof Error ? metaErr.message : String(metaErr)}`;
      }
    } else {
      const reason = `unknown asset type: ${asset.type}`;
      record.status = 'skipped';
      record.error = reason;
      await appendFile(skippedLogPath, `${asset.id}\t${asset.originalFileName}\t${reason}\n`);
    }
  } catch (err) {
    record.status = 'failed';
    record.error = err instanceof Error ? err.message : String(err);
    await appendFile(
      skippedLogPath,
      `${asset.id}\t${asset.originalFileName}\t${record.error}\n`,
    );
  }

  return record;
}

async function tryUnlink(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch {
    // best-effort
  }
}

async function maybeRenameForContentType(
  path: string,
  contentType: string,
  usedNames: Set<string>,
): Promise<string> {
  if (!contentType.includes('webp')) return path;
  const newPath = path.replace(/\.jpg$/, '.webp');
  if (newPath === path) return path;
  // Reserve the new name (the .jpg name was already reserved; swap it)
  if (!usedNames.has(newPath)) {
    usedNames.delete(path);
    usedNames.add(newPath);
    const { rename } = await import('fs/promises');
    await rename(path, newPath);
    return newPath;
  }
  // Collision on .webp name — keep the .jpg path as-is (content is still valid)
  return path;
}

export async function processUser(
  userCtx: UserContext,
  config: RunConfig,
  manifest: ManifestAccumulator,
  skippedLogPath: string,
): Promise<void> {
  const userDir = join(config.outputDir, sanitizeUsername(userCtx.username));
  await mkdir(userDir, { recursive: true });

  console.log(`\nEnumerating assets for user "${userCtx.username}"...`);

  // Collect all assets, deduplicating across library calls
  const assets: AssetResponseDto[] = [];
  const seenIds = new Set<string>();

  const collect = async (gen: AsyncGenerator<AssetResponseDto>) => {
    for await (const asset of gen) {
      if (!seenIds.has(asset.id)) {
        seenIds.add(asset.id);
        assets.push(asset);
      }
    }
  };

  if (userCtx.selectedLibraryIds.length === 0) {
    await collect(enumerateAssets(config.serverUrl, userCtx.apiKey));
  } else {
    for (const libId of userCtx.selectedLibraryIds) {
      await collect(enumerateAssets(config.serverUrl, userCtx.apiKey, libId));
    }
  }

  if (assets.length === 0) {
    console.log(`  No assets found for user "${userCtx.username}".`);
    return;
  }

  console.log(`  Found ${assets.length} assets. Downloading...`);

  const bar = new SingleBar(
    {
      format: `  {bar} {percentage}% | {value}/{total} | ETA: {eta}s`,
      clearOnComplete: false,
      hideCursor: true,
    },
    Presets.shades_classic,
  );
  bar.start(assets.length, 0);

  const usedNames = new Set<string>();
  const limit = pLimit(config.concurrency);
  const tasks: Promise<void>[] = [];

  for (const asset of assets) {
    const task = limit(async () => {
      const record = await processAsset(
        asset,
        userCtx,
        config,
        userDir,
        usedNames,
        skippedLogPath,
      );
      manifest.add(record);
      bar.increment();
    });
    tasks.push(task);
  }

  await Promise.all(tasks);
  bar.stop();
}

function sanitizeUsername(name: string): string {
  return name.replace(/[/\\:*?"<>|]/g, '_').slice(0, 200);
}
