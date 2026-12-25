import { ToolError } from './errors.ts';
import { Cache, readBody } from './rpc.ts';

type Section = { heading: string; anchor: string; text: string };
export type Page = { path: string; title: string; text: string; sections: Section[] };

const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-');
const tokens = (s: string) => s.toLowerCase().match(/[a-z][a-z0-9_]*|\d[\d,.]*\d|\d/g) ?? [];

/** Drop what only a browser can use: imports, components, tabs, images. */
function plain(md: string): string {
  let fence = false;
  return md
    .split('\n')
    .filter((l) => {
      if (/^\s*```/.test(l)) fence = !fence;
      if (fence) return true;
      return !/^\s*(import\s.+from|<\/?(Tabs|TabItem|svg|path|rect|text|g|line|defs|marker|circle|polygon|[A-Z]\w*)\b|!\[)/.test(l);
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Split the one-file text of the docs site (llms-full.txt) into pages and sections. */
export function parseDocs(full: string, siteUrl: string): Page[] {
  const parts = full.split(/^---\nsource: (\S+)\n---$/m);
  const pages: Page[] = [];
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const path = parts[i]!.replace(siteUrl, '').replace(/^https?:\/\/[^/]+/, '') || '/';
    const text = plain(parts[i + 1]!);
    const last = path.split('/').filter(Boolean).at(-1) ?? 'home';
    const title = last.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    const sections: Section[] = [];
    let cur: Section = { heading: title, anchor: '', text: '' };
    let fence = false;
    for (const line of text.split('\n')) {
      if (/^\s*```/.test(line)) fence = !fence;
      const h = fence ? null : /^#{2,4}\s+(.+?)\s*$/.exec(line);
      if (h) {
        if (cur.text.trim()) sections.push(cur);
        const heading = h[1]!.replace(/[`*]/g, '');
        cur = { heading, anchor: slug(heading), text: '' };
      } else {
        cur.text += `${line}\n`;
      }
    }
    if (cur.text.trim()) sections.push(cur);
    pages.push({ path, title, text, sections });
  }
  return pages;
}

/** Rank sections by the words they share with the query (BM25; words in a heading or the path count more). */
export function searchPages(pages: Page[], query: string, limit: number) {
  const q = [...new Set(tokens(query))].filter((t) => t.length > 1 || /\d/.test(t));
  if (!q.length) return [];
  const docs = pages.flatMap((p) =>
    p.sections.map((s) => {
      const count = new Map<string, number>();
      const add = (text: string, weight: number) => {
        for (const t of tokens(text)) count.set(t, (count.get(t) ?? 0) + weight);
      };
      add(s.text, 1);
      add(s.heading, 6);
      add(`${p.path.replace(/[/-]/g, ' ')}`, 3);
      return { p, s, count, len: s.text.length / 6 + 20 };
    }),
  );
  const avg = docs.reduce((a, d) => a + d.len, 0) / Math.max(docs.length, 1);
  const idf = new Map(q.map((t) => {
    const n = docs.filter((d) => d.count.has(t)).length;
    return [t, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))] as const;
  }));
  return docs
    .map((d) => {
      let score = 0;
      for (const t of q) {
        const f = d.count.get(t) ?? 0;
        if (f) score += (idf.get(t)! * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.len) / avg));
      }
      return { ...d, score };
    })
    .filter((d) => d.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((d) => ({ page: d.p.path, section: d.s.heading, anchor: d.s.anchor, excerpt: excerpt(d.s.text, q) }));
}

function excerpt(text: string, q: string[], max = 320): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const low = flat.toLowerCase();
  const hits = q.map((t) => low.indexOf(t)).filter((i) => i >= 0);
  const at = hits.length ? Math.max(0, Math.min(...hits) - 60) : 0;
  return `${at ? '...' : ''}${flat.slice(at, at + max)}${flat.length > at + max ? '...' : ''}`;
}

/** The public documentation, read from its one-file text version and kept for an hour. */
export class Docs {
  private readonly cache = new Cache();
  private readonly textUrl: string;
  private readonly siteUrl: string;

  constructor(textUrl: string, siteUrl: string) {
    this.textUrl = textUrl;
    this.siteUrl = siteUrl;
  }

  pages(): Promise<Page[]> {
    return this.cache.get('docs', 3_600_000, async () => {
      let res: Response;
      try {
        res = await fetch(this.textUrl, { signal: AbortSignal.timeout(20_000) });
      } catch (e) {
        throw new ToolError(`the docs site did not answer (${(e as Error).name})`, `Read ${this.siteUrl} in a browser or try again.`);
      }
      if (!res.ok) throw new ToolError(`the docs site answered HTTP ${res.status}`);
      const pages = parseDocs(await readBody(res), this.siteUrl);
      if (!pages.length) throw new ToolError('the docs text could not be read');
      return pages;
    });
  }

  async search(query: string, limit: number) {
    return searchPages(await this.pages(), query, limit);
  }

  /** One page, or one section of it, in parts of at most `max` characters. */
  async read(ref: string, section: string | undefined, offset: number, max = 12_000) {
    const pages = await this.pages();
    const [rawPath, hash] = ref.trim().replace(/^https?:\/\/[^/]+/, '').split('#');
    const path = `/${(rawPath ?? '').replace(/^\/+|\/+$/g, '')}/`.replace('//', '/');
    const page = pages.find((p) => p.path === path) ?? pages.find((p) => path !== '/' && p.path.endsWith(path));
    if (!page) {
      throw new ToolError(`no docs page "${path.slice(0, 80)}"`, `Pages: ${pages.map((p) => p.path).join(' ')}`);
    }
    let text = page.text;
    let heading: string | undefined;
    const want = section ?? hash;
    if (want) {
      const s = page.sections.find((x) => x.anchor === slug(want) || x.heading.toLowerCase() === want.toLowerCase());
      if (!s) throw new ToolError(`no section "${want.slice(0, 60)}" on ${page.path}`, `Sections: ${page.sections.map((x) => x.heading).join(' | ')}`);
      text = s.text.trim();
      heading = s.heading;
    }
    const part = text.slice(offset, offset + max);
    return {
      page: page.path,
      url: `${this.siteUrl}${page.path}`,
      ...(heading ? { section: heading } : { sections: page.sections.map((s) => s.heading) }),
      text: part,
      ...(offset + max < text.length ? { next_offset: offset + max, total_chars: text.length } : {}),
    };
  }
}
