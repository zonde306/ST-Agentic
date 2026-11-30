import type { RawLoreEntry } from './messages';

export type ToolVisibility = 'public' | 'lorebook';

export type LoreFilePermission = 'r' | 'rw' | 'w';

export type LoreFileWriteMode = 'overlay' | 'permanent';

export interface LoreFileMountSpec {
    /** Normalized VFS mount path (always begins with `/`). */
    path: string;
    /** Access permission (`'r'` default, `'rw'`, or `'w'` write-only). */
    perm: LoreFilePermission;
    /** Write persistence mode (`'overlay'` default or `'permanent'` native WI write). */
    writeMode: LoreFileWriteMode;
}

export interface LoreFileDescriptor extends LoreFileMountSpec {
    entry: RawLoreEntry;
    sourceWorld?: string;
}

export type WICategory =
    | 'system_rule'
    | 'core_manifest'
    | 'on_demand_archive'
    | 'dynamic_or_trigger';

export interface ParsedDecorator {
    name: string;
    rawArgs: string;
    args: string[];
    params: Record<string, string>;
}

export interface ClassifiedLoreEntry {
    entry: RawLoreEntry;
    category: WICategory;
    vfsPath: string;
    slug: string;
    decorators: ParsedDecorator[];
    cleanContent: string;
    charCount: number;
    overridden?: boolean;
    reason?: string;
}

export interface RadarCandidate {
    path: string;
    world: string;
    uid: number;
    title: string;
    status: 'unread' | 'updated';
    matchedKeywords: string[];
    secondaryKeys?: string[];
    charCount: number;
    contentHash: string;
    order: number;
    specificity: number;
}

export interface RadarScanResult {
    candidates: RadarCandidate[];
    totalMatched: number;
    overflowCount: number;
    hintXml: string;
}

/** Global SillyTavern World Info scan & activation settings exposed via `HostBridge`. */
export interface HostWorldInfoSettings {
    scanDepth: number;
    recursive: boolean;
    maxRecursionSteps: number;
    caseSensitive: boolean;
    matchWholeWords: boolean;
    useGroupScoring: boolean;
    minActivations: number;
    minActivationsDepthMax: number;
    budgetPercent: number;
    budgetCap: number;
}
