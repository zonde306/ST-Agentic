import { DecoratorParser, parseToolDecoratorMeta } from '@/core/lore';
import type { CustomToolConfig, RawLoreEntry } from '@/core/types';
import type { ToolDefinition, ToolRegistry } from './registry';
import { type ScriptSandbox, throwIfAborted } from './script-sandbox';
import { compileSlashBridgeTool } from './slash-tool';

export interface CompileCustomToolOptions {
    sandboxId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
}

export interface RegisterCustomToolsOptions extends CompileCustomToolOptions {
    replace?: boolean;
    agentId?: string;
}

export interface RegisterCustomToolsResult {
    registered: string[];
    errors: Array<{ id: string; name: string; error: string }>;
}

/**
 * Compile a `CustomToolConfig` (`kind: 'js'` or `kind: 'slash_bridge'`) into one
 * or more validated `ToolDefinition` instances.
 */
export async function compileCustomToolConfig(
    config: CustomToolConfig,
    sandbox?: ScriptSandbox,
    options: CompileCustomToolOptions = {},
): Promise<ToolDefinition[]> {
    throwIfAborted(options.signal);

    if (config.kind === 'slash_bridge') {
        return [compileSlashBridgeTool(config)];
    }

    if (!sandbox) {
        throw new Error(`Custom JS tool "${config.name || config.id}" requires a ScriptSandbox instance.`);
    }

    const code = (config.code ?? '').trim();
    if (!code) {
        throw new Error(`Custom JS tool "${config.name || config.id}" has empty source code.`);
    }

    const sandboxId = options.sandboxId?.trim() || config.id?.trim() || config.name?.trim() || 'custom_js_tool';
    const compiledList = await sandbox.compileCustomTools(code, {
        id: sandboxId,
        allowNetwork: config.allowNetwork ?? true,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
    });

    if (compiledList.length === 0) {
        throw new Error(`Custom JS tool "${config.name || config.id}" did not export any defineTool() definition.`);
    }

    return compiledList.map((compiled) => ({
        name: compiled.name || config.name.trim(),
        description: compiled.description || config.description,
        parameters: compiled.parameters,
        ...(compiled.strict !== undefined ? { strict: compiled.strict } : {}),
        source: 'custom_js',
        ...(config.allowedAgents?.length ? { allowedAgents: [...config.allowedAgents] } : {}),
        execute: (args, ctx) => compiled.execute(args as Record<string, unknown>, ctx),
    }));
}

/**
 * Compile a `@@tool <name>` World Info entry into validated `ToolDefinition[]`
 * via `ScriptSandbox`.
 */
export async function compileLoreToolEntry(
    entry: RawLoreEntry,
    sandbox: ScriptSandbox,
    options: CompileCustomToolOptions = {},
): Promise<ToolDefinition[]> {
    const parsed = DecoratorParser.parseEntry(entry);
    const toolMeta = parseToolDecoratorMeta(entry, parsed.decorators);
    if (!toolMeta) {
        throw new Error(`Lorebook entry "${entry.world}/${entry.uid}" does not contain a @@tool decorator.`);
    }

    const config: CustomToolConfig = {
        id: `lore:${entry.world}:${entry.uid}`,
        name: toolMeta.name,
        kind: 'js',
        description: entry.comment?.trim() || toolMeta.name,
        enabled: !entry.disable,
        code: parsed.cleanContent,
        allowNetwork: toolMeta.allowNetwork,
    };

    const compiled = await compileCustomToolConfig(config, sandbox, {
        ...options,
        ...(options.timeoutMs === undefined && toolMeta.timeoutMs !== undefined
            ? { timeoutMs: toolMeta.timeoutMs }
            : {}),
    });

    return compiled.map((tool) => ({
        ...tool,
        visibility: toolMeta.visibility,
        ...(toolMeta.sourceWorld ? { sourceWorld: toolMeta.sourceWorld } : {}),
    }));
}

/**
 * Compile and register enabled `CustomToolConfig[]` into a `ToolRegistry`.
 * Optionally filters by `agentId` against `config.allowedAgents`.
 */
export async function registerCustomTools(
    registry: ToolRegistry,
    configs: readonly CustomToolConfig[],
    sandbox?: ScriptSandbox,
    options: RegisterCustomToolsOptions = {},
): Promise<RegisterCustomToolsResult> {
    const registered: string[] = [];
    const errors: Array<{ id: string; name: string; error: string }> = [];

    for (const config of configs) {
        throwIfAborted(options.signal);
        if (!config.enabled) {
            continue;
        }
        if (
            options.agentId
            && config.allowedAgents?.length
            && !config.allowedAgents.includes(options.agentId)
        ) {
            continue;
        }

        try {
            const tools = await compileCustomToolConfig(config, sandbox, options);
            for (const tool of tools) {
                registry.register(tool, { replace: options.replace ?? true });
                registered.push(tool.name);
            }
        } catch (error) {
            errors.push({
                id: config.id,
                name: config.name,
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    return { registered, errors };
}
