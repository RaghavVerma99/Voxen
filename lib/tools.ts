import { config } from "./config";
import { errorMessage, logWarning } from "./logger";
import {
  WORKFLOW_TOOL_NAMES,
  WORKFLOW_TOOL_SCHEMAS,
  runWorkflowTool,
} from "./workflow-tools";
import type { WorkflowSource } from "./workflow-store";

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** Web search is always available; workflow tools are flag-gated. */
export const TOOL_SCHEMAS: ToolSchema[] = [
  {
    type: "function",
    function: {
      name: "search_web",
      description:
        "Search the web and return current, up-to-date information. Use this for questions about recent events, latest releases, prices, or anything that may have changed after the model's training cutoff.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "The search query the user is asking about.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
    },
  },
];

const MAX_RESULTS = 5;
const MAX_SNIPPET_CHARS = 600;

interface SearchResult {
  title: string;
  url: string;
  body: string;
}

type Provider = "tavily" | "duckduckgo";

export function activeSearchProvider(): Provider {
  if (config.searchProvider === "tavily") return "tavily";
  if (config.searchProvider === "duckduckgo") return "duckduckgo";
  return config.tavilyApiKey.trim() ? "tavily" : "duckduckgo";
}

function truncate(value: string): string {
  const trimmed = value.replace(/\s+/g, " ").trim();
  return trimmed.length > MAX_SNIPPET_CHARS
    ? `${trimmed.slice(0, MAX_SNIPPET_CHARS - 1)}…`
    : trimmed;
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const unique: SearchResult[] = [];
  for (const result of results) {
    if (!result.url || seen.has(result.url)) continue;
    seen.add(result.url);
    unique.push(result);
  }
  return unique;
}

async function tavilySearch(query: string): Promise<SearchResult[]> {
  const response = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      api_key: config.tavilyApiKey,
      query,
      max_results: MAX_RESULTS,
      search_depth: "basic",
      include_answer: false,
    }),
    signal: AbortSignal.timeout(config.searchTimeoutMs),
  });

  if (!response.ok) {
    throw new Error(`tavily HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    results?: Array<{ title?: string; url?: string; content?: string }>;
  };

  return (data.results ?? [])
    .filter((result): result is { title?: string; url: string; content?: string } =>
      Boolean(result.url),
    )
    .map((result) => ({
      title: result.title?.trim() || result.url,
      url: result.url,
      body: truncate(result.content ?? ""),
    }));
}

function decodeBounce(href: string): string | null {
  const match = href.match(/[?&]uddg=([^&]+)/);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, entity: string) => {
      if (entity[0] === "#") {
        const hex = entity[1]?.toLowerCase() === "x";
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (Number.isInteger(code) && code > 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return match;
          }
        }
        return match;
      }
      return HTML_ENTITIES[entity.toLowerCase()] ?? match;
    },
  );
}

function stripHtml(value: string): string {
  return decodeEntities(value.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function readAttribute(attributes: string, name: string): string {
  const pattern = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "i",
  );
  const match = pattern.exec(attributes);
  if (!match) return "";
  return decodeEntities(match[1] ?? match[2] ?? match[3] ?? "");
}

function hasClass(attributes: string, className: string): boolean {
  return readAttribute(attributes, "class")
    .split(/\s+/)
    .includes(className);
}

/**
 * Minimal extractor for DuckDuckGo Lite's table layout. It parses only the
 * attributes/cells needed for result title, URL, and adjacent snippet, which
 * keeps untrusted HTML off a general-purpose DOM parser.
 */
function parseDuckDuckGoResults(html: string): SearchResult[] {
  const rows = html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi);
  const results: SearchResult[] = [];
  let pending: SearchResult | null = null;

  for (const rowMatch of rows) {
    const row = rowMatch[1] ?? "";
    let foundInRow = false;
    for (const anchorMatch of row.matchAll(
      /<a\b([^>]*)>([\s\S]*?)<\/a>/gi,
    )) {
      const attributes = anchorMatch[1] ?? "";
      const rel = readAttribute(attributes, "rel").split(/\s+/);
      if (!rel.includes("nofollow")) continue;
      const target = decodeBounce(readAttribute(attributes, "href"));
      if (!target) continue;
      const title = stripHtml(anchorMatch[2] ?? "");
      if (!title) continue;
      const result: SearchResult = { title, url: target, body: "" };
      results.push(result);
      pending = result;
      foundInRow = true;
    }

    if (!foundInRow && pending) {
      for (const cellMatch of row.matchAll(
        /<td\b([^>]*)>([\s\S]*?)<\/td>/gi,
      )) {
        if (!hasClass(cellMatch[1] ?? "", "result-snippet")) continue;
        pending.body = truncate(stripHtml(cellMatch[2] ?? ""));
        pending = null;
        break;
      }
    }
  }
  return results;
}

async function duckDuckGoSearch(query: string): Promise<SearchResult[]> {
  const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
  const response = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36",
    },
    signal: AbortSignal.timeout(config.searchTimeoutMs),
  });

  if (!response.ok) {
    throw new Error(`duckduckgo HTTP ${response.status}`);
  }

  return parseDuckDuckGoResults(await response.text());
}

export async function searchWeb(query: string): Promise<string> {
  if (!query.trim()) {
    return JSON.stringify({ error: "empty query" });
  }

  try {
    const provider = activeSearchProvider();
    let results: SearchResult[];

    try {
      results =
        provider === "tavily"
          ? await tavilySearch(query)
          : await duckDuckGoSearch(query);
    } catch (err) {
      // If the paid provider fails, fall back to the keyless scraper.
      if (provider === "tavily") {
        logWarning("search.tavily_failed", { message: errorMessage(err) });
        results = await duckDuckGoSearch(query);
      } else {
        throw err;
      }
    }

    const unique = dedupe(results).slice(0, MAX_RESULTS);
    if (unique.length === 0) {
      return JSON.stringify({ error: "no results" });
    }
    return JSON.stringify(unique);
  } catch (err) {
    return JSON.stringify({ error: `search failed: ${errorMessage(err)}` });
  }
}

export interface ToolContext {
  /** Server-owned session id; tools must never trust a model-supplied id. */
  sessionId?: string;
  /** Which transport initiated the tool, recorded on appointment audit fields. */
  source?: WorkflowSource;
}

export function activeToolSchemas(): ToolSchema[] {
  return config.workflowEnabled
    ? [...TOOL_SCHEMAS, ...WORKFLOW_TOOL_SCHEMAS]
    : TOOL_SCHEMAS;
}

export async function runTool(
  name: string,
  argumentsJson: string,
  context: ToolContext = {},
): Promise<string> {
  if (name === "search_web") {
    let query = "";
    try {
      const args = JSON.parse(argumentsJson || "{}") as { query?: unknown };
      query = typeof args.query === "string" ? args.query : "";
    } catch {
      query = "";
    }
    return searchWeb(query);
  }

  if (WORKFLOW_TOOL_NAMES.has(name)) {
    if (!config.workflowEnabled) {
      return JSON.stringify({ ok: false, reason: "workflow is disabled" });
    }
    const result = await runWorkflowTool(
      name,
      argumentsJson,
      context.sessionId,
      context.source,
    );
    if (result !== null) return result;
  }

  return JSON.stringify({ error: `unknown tool: ${name}` });
}
