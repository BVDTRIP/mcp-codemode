import { redactSecrets } from "../security/redactor.ts";

export interface McpImageBlock {
  type: "image";
  data: string;
  mimeType: string;
  [key: string]: unknown;
}

export interface McpAudioBlock {
  type: "audio";
  data: string;
  mimeType: string;
  [key: string]: unknown;
}

export interface McpResourceLinkBlock {
  type: "resource_link";
  uri: string;
  name?: string;
  description?: string;
  mimeType?: string;
  [key: string]: unknown;
}

export interface McpResourceBlock {
  type: "resource";
  resource: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export type McpContentBlock =
  | McpImageBlock
  | McpAudioBlock
  | McpResourceLinkBlock
  | McpResourceBlock;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isMcpContentBlock(value: unknown): value is McpContentBlock {
  if (!isRecord(value)) return false;
  const blockType = value.type;
  if (blockType === "image" || blockType === "audio") {
    return typeof value.data === "string" && typeof value.mimeType === "string";
  }
  if (blockType === "resource_link") {
    return typeof value.uri === "string";
  }
  if (blockType === "resource") {
    return isRecord(value.resource) && typeof value.resource.uri === "string";
  }
  return false;
}

export function extractMcpContentBlocks(
  payload: unknown,
  existingBlocks?: McpContentBlock[],
): { sanitized: unknown; blocks: McpContentBlock[] } {
  const blocks: McpContentBlock[] = existingBlocks ?? [];
  const ancestors = new WeakSet<object>();

  function walk(value: unknown): unknown {
    if (value === null || typeof value !== "object") {
      return value;
    }

    if (isMcpContentBlock(value)) {
      blocks.push({ ...value });
      return `[${value.type} #${blocks.length} extracted]`;
    }

    if (ancestors.has(value)) {
      return "[Circular]";
    }

    ancestors.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => walk(item));
      }

      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = walk(v);
      }
      return out;
    } finally {
      ancestors.delete(value);
    }
  }

  const sanitized = walk(payload);
  return { sanitized, blocks };
}

export function redactMcpContentBlocks(blocks: McpContentBlock[]): McpContentBlock[] {
  return blocks.map((block) => {
    if (block.type === "image" || block.type === "audio") {
      const { data, mimeType, ...rest } = block;
      const redactedRest = redactSecrets(rest) as Record<string, unknown>;
      return {
        ...redactedRest,
        type: block.type,
        data,
        mimeType,
      } as McpContentBlock;
    }
    if (block.type === "resource_link") {
      return redactSecrets(block) as McpResourceLinkBlock;
    }
    if (block.type === "resource") {
      const { resource, ...outerRest } = block;
      const { blob, ...resourceRest } = resource;
      const redactedOuter = redactSecrets(outerRest) as Record<string, unknown>;
      const redactedResource = redactSecrets(resourceRest) as Record<string, unknown>;
      return {
        ...redactedOuter,
        type: "resource",
        resource: {
          ...redactedResource,
          ...(blob !== undefined ? { blob } : {}),
        },
      } as McpResourceBlock;
    }
    return block;
  });
}
