export type PreviewSize = 'thumbnail' | 'preview';

export interface RunConfig {
  serverUrl: string;
  apiKeys: string[];
  outputDir: string;
  previewSize?: PreviewSize;
  allLibraries: boolean;
  concurrency: number;
}

export interface LibraryInfo {
  id: string;
  name: string;
  assetCount: number;
}

export interface UserContext {
  apiKey: string;
  userId: string;
  username: string;
  email: string;
  libraries: LibraryInfo[];
  selectedLibraryIds: string[];
}

export type AssetStatus = 'downloaded' | 'skipped' | 'failed';

export interface AssetRecord {
  assetId: string;
  userId: string;
  username: string;
  originalFileName: string;
  outputPath: string | null;
  status: AssetStatus;
  previewSize: PreviewSize | 'video' | null;
  metadataWritten: boolean;
  error?: string;
}

export interface RunSummary {
  totalScanned: number;
  downloaded: number;
  metadataWritten: number;
  skipped: number;
  failed: number;
}
