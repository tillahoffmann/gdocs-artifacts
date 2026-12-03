// The rules for each kind of content: how it reads from the Docs API, how it shows in docmd, and which
// requests change it. The renderer, parser and planner are generic over these tables, so a new kind of
// content is a new entry here.
import type { docs_v1 } from "googleapis";
import type { Html, PhrasingContent } from "mdast";

type Tab = docs_v1.Schema$DocumentTab;
type TextStyle = docs_v1.Schema$TextStyle;
type Request = docs_v1.Schema$Request;
type ParagraphElement = docs_v1.Schema$ParagraphElement;
type Location = docs_v1.Schema$Location;

// ---- Marks: inline formatting on text and elements ----

export type MarkValue = true | string;
export type Marks = Record<string, MarkValue>;

export type MarkRule = {
  name: string;
  /** The mark's value in a doc text style, if it's set. */
  read(ts: TextStyle): MarkValue | undefined;
  /** The text style and field mask that set the mark to `value`, or clear it. */
  write(value: MarkValue | undefined): { textStyle: TextStyle; fields: string };
  /** The Markdown node: a wrapper around phrasing content (value: the link URL, or true), or the inline code leaf. */
  mdast: "link" | "delete" | "strong" | "emphasis" | "inlineCode";
};

const MONOSPACE = /mono|courier|code|consolas/i;
const flag = (name: string, field: keyof TextStyle, mdast: MarkRule["mdast"]): MarkRule => ({
  name,
  read: (ts) => (ts[field] ? true : undefined),
  write: (value) => ({ textStyle: { [field]: !!value }, fields: field }),
  mdast,
});

/** Wrappers nest in this order, outermost first. */
export const MARKS: MarkRule[] = [
  {
    name: "link",
    read: (ts) => ts.link?.url ?? undefined,
    write: (url) => ({ textStyle: typeof url === "string" ? { link: { url } } : {}, fields: "link" }),
    mdast: "link",
  },
  flag("strike", "strikethrough", "delete"),
  flag("bold", "bold", "strong"),
  flag("italic", "italic", "emphasis"),
  {
    name: "code",
    read: (ts) => (MONOSPACE.test(ts.weightedFontFamily?.fontFamily ?? "") ? true : undefined),
    write: (code) => ({
      textStyle: code ? { weightedFontFamily: { fontFamily: "Roboto Mono" } } : {},
      fields: "weightedFontFamily",
    }),
    mdast: "inlineCode",
  },
];

/** Whether two atoms' formatting is the same, as far as docmd shows it. */
export const sameMarks = (a: Marks = {}, b: Marks = {}) => MARKS.every((m) => a[m.name] === b[m.name]);

/** Whether the marks are code's. */
export const isCode = (marks: Marks) => MARKS.some((m) => m.mdast === "inlineCode" && marks[m.name]);

export function readMarks(ts: TextStyle = {}): Marks {
  const marks: Marks = {};
  for (const m of MARKS) {
    const value = m.read(ts);
    if (value !== undefined) marks[m.name] = value;
  }
  return marks;
}

// ---- Elements: chips and other inline elements, each one index in the doc ----

export type ElementContext = { tab: Tab; footnoteLabel(id: string): string };
export type ElementRule = {
  /** The paragraph element's field in the Docs API. */
  field: keyof ParagraphElement;
  /** Its identity, which the diff compares, and its docmd. */
  read(pe: ParagraphElement, ctx: ElementContext): { key: string; nodes: PhrasingContent[] };
  /** The request that adds an element with the key read gives at `location`, or why it can't be added;
   * undefined for keys of other rules. */
  insert?(key: string, location: Location, tab: Tab): Request | string | undefined;
};

/** Backslash-escapes `\`, `}` and the given characters in a token or comment field. */
export const field = (s: string, extra = "") =>
  s.replace(new RegExp(`[\\\\}${extra.replace(/./g, "\\$&")}]`, "g"), "\\$&");
/** The start of a comment's text in docmd that says who wrote it: `@Author: ` or `@Author; status: `. */
export const BYLINE = /^@(?:\\.|[^\\:;])+(?:; \w+)?: /;
/** Text written with `field`. */
export const unescapeField = (s: string) => s.replace(/\\(.)/g, "$1");
export const raw = (value: string): Html => ({ type: "html", value });
const token = (t: string) => ({ key: t, nodes: [raw(t)] });
/** The fields of a token with the given kind, split at unescaped `separator`s (or undefined for another kind). */
function fields(key: string, kind: string, separator: string) {
  const m = key.match(new RegExp(`^\\{\\{${kind}:(.*)\\}\\}$`, "s"));
  if (!m) return undefined;
  const out: string[] = [];
  let part = "";
  for (const [, escaped, ch] of (m[1] ?? "").matchAll(/\\(.)|(.)/gs)) {
    if (ch === separator && !out.length) {
      out.push(part);
      part = "";
    } else part += escaped ?? ch;
  }
  return [...out, part];
}

export const ELEMENTS: ElementRule[] = [
  {
    field: "person",
    read: (pe) => {
      const { name, email } = pe.person?.personProperties ?? {};
      return {
        key: `person:${email}`,
        nodes: [
          raw("@"),
          { type: "link", url: `mailto:${email}`, children: [{ type: "text", value: name ?? email ?? "" }] },
        ],
      };
    },
    insert: (key, location) =>
      key.startsWith("person:") ? { insertPerson: { location, personProperties: { email: key.slice(7) } } } : undefined,
  },
  {
    field: "footnoteReference",
    read: (pe, ctx) => {
      const id = pe.footnoteReference?.footnoteId ?? "";
      const label = ctx.footnoteLabel(id);
      return { key: `footnote:${id}`, nodes: [{ type: "footnoteReference", identifier: label, label }] };
    },
  },
  {
    field: "dateElement",
    read: (pe) => token(`{{date:${date(pe.dateElement?.dateElementProperties ?? {})}}}`),
    // A date alone is noon UTC on that day (as Docs writes one); a timestamp shows its time.
    insert: (key, location) => {
      const [value] = fields(key, "date", "") ?? [];
      if (value === undefined) return undefined;
      const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
      if (!day && Number.isNaN(Date.parse(value)))
        return `${key}: a date is {{date:YYYY-MM-DD}}, or a timestamp such as {{date:2026-12-01T09:30:00Z}}.`;
      const timestamp = day ? `${value}T12:00:00Z` : new Date(value).toISOString();
      return {
        insertDate: {
          location,
          dateElementProperties: { timestamp, ...(day ? {} : { timeFormat: "TIME_FORMAT_HOUR_MINUTE" }) },
        },
      };
    },
  },
  {
    field: "richLink",
    read: (pe) => {
      const { uri, title } = pe.richLink?.richLinkProperties ?? {};
      return token(`{{link:${field(uri ?? "", "|")}|${field(title ?? "")}}}`);
    },
    // Docs gives the chip the title of what it links to.
    insert: (key, location) => {
      const [uri] = fields(key, "link", "|") ?? [];
      return uri === undefined ? undefined : { insertRichLink: { location, richLinkProperties: { uri } } };
    },
  },
  {
    field: "dropdown",
    read: (pe, ctx) => {
      const { dropdownDefinitionId, displayValue } = pe.dropdown?.dropdownProperties ?? {};
      const title = ctx.tab.dropdownDefinitions?.[dropdownDefinitionId ?? ""]?.dropdownDefinitionProperties?.title;
      return token(`{{dropdown:${field(title ?? "", "=")}=${field(displayValue ?? "")}}}`);
    },
    // One of the tab's dropdowns, by its title, with one of its options.
    insert: (key, location, tab) => {
      const [title, value] = fields(key, "dropdown", "=") ?? [];
      if (title === undefined) return undefined;
      const all = Object.values(tab.dropdownDefinitions ?? {});
      const definition = all.find((d) => d.dropdownDefinitionProperties?.title === title);
      const option = definition?.dropdownDefinitionProperties?.options?.find((o) => o.displayValue === value);
      if (!definition || !option)
        return `${key}: a new dropdown is one the tab has, with one of its options: ${
          all.map((d) => `{{dropdown:${field(d.dropdownDefinitionProperties?.title ?? "", "=")}=…}}`).join(", ") ||
          "it has none"
        }.`;
      return {
        insertDropdown: {
          location,
          dropdownDefinitionId: definition.dropdownDefinitionId ?? null,
          selectedOptionId: option.optionId ?? null,
        },
      };
    },
  },
];

/** The request that adds the element with this key at `location`, or why it can't be added. */
export function insertElement(key: string, location: Location, tab: Tab): Request | string {
  for (const rule of ELEMENTS) {
    const request = rule.insert?.(key, location, tab);
    if (request !== undefined) return request;
  }
  return key.startsWith("footnote:")
    ? "a footnote reference can't be moved or copied; adding footnotes isn't supported yet."
    : `${key} can't be added: opaque tokens stand for what docmd can't show.`;
}

/** Any other element: an opaque token with its kind and ID, which edits keep. */
export function opaque(pe: ParagraphElement) {
  const { startIndex: _, endIndex: __, ...rest } = pe;
  const [kind, value] = Object.entries(rest)[0] ?? ["unknown", {}];
  const id = Object.entries(value ?? {}).find(([k]) => k.endsWith("Id") && !k.startsWith("suggested"))?.[1];
  return token(`{{opaque:${kind}${typeof id === "string" ? `:${id}` : ""}}}`);
}

/** Structural elements without a Markdown form, shown as a paragraph holding just their token. */
export const BLOCKS = ["tableOfContents", "sectionBreak"] as const;
export const blockToken = (kind: (typeof BLOCKS)[number]) => `{{opaque:${kind}}}`;

/** The date in the chip's time zone, plus the time if the chip shows one. */
function date(p: docs_v1.Schema$DateElementProperties) {
  if (p.timeFormat && p.timeFormat !== "TIME_FORMAT_DISABLED") return p.timestamp ?? "";
  const timeZone = p.timeZoneId && p.timeZoneId !== "etc/UTC" ? p.timeZoneId : "UTC";
  return new Intl.DateTimeFormat("en-CA", { timeZone }).format(new Date(p.timestamp ?? 0));
}

// ---- Paragraph properties: what docmd shows of a paragraph's style ----

export type Props = {
  /** Heading level, 0 for any other paragraph. */
  heading: number;
  /** List membership; `id` groups items into lists and `number` is the item's number, for rendering only. */
  list?: { id: string; level: number; ordered: boolean; number: number };
};

/** A paragraph, once the text is written: where it starts (unknown right after a table), the index of its
 * paragraph end, its props now and as the docmd says, and whether the edit adds it. */
export type Paragraph = { start?: number; end: number; current: Props; desired: Props; added?: boolean };
type Where = (fields: { index?: number; startIndex?: number; endIndex?: number }) => {
  index?: number;
  startIndex?: number;
  endIndex?: number;
  segmentId?: string;
  tabId?: string;
};

export type ParagraphRule = {
  /** Whether docmd shows the two the same. */
  same(a: Props, b: Props): boolean;
  /** Whether the paragraph at `k` needs a change (by default, if its props aren't the same). */
  differs?(paragraphs: Paragraph[], k: number): boolean;
  /** The paragraphs that changing the given ones involves (by default, just those), in order; as suggestions
   * or not. */
  involves?(paragraphs: Paragraph[], changed: number[], suggest: boolean): number[];
  /** The requests that give the paragraphs at `ks` their desired props, or why that isn't supported. */
  change(paragraphs: Paragraph[], ks: number[], where: Where, suggest: boolean): Request[] | string;
};

/** Runs of consecutive paragraphs among `ks` for which `key` is the same. */
function runs(ks: number[], key: (k: number) => unknown = () => 0) {
  const out: number[][] = [];
  for (const k of ks) {
    const run = out.at(-1);
    const last = run?.at(-1);
    if (run && last === k - 1 && key(last) === key(k)) run.push(k);
    else out.push([k]);
  }
  return out;
}

const sameList = (a: Props, b: Props) => a.list?.ordered === b.list?.ordered && a.list?.level === b.list?.level;

export const PARAGRAPH_RULES: ParagraphRule[] = [
  {
    same: (a, b) => a.heading === b.heading,
    change: (ps, ks, where) =>
      runs(ks, (k) => ps[k]?.desired.heading).map((run) => {
        const heading = ps[run[0] as number]?.desired.heading;
        return {
          updateParagraphStyle: {
            range: where({ startIndex: ps[run[0] as number]?.end, endIndex: (ps[run.at(-1) as number]?.end ?? 0) + 1 }),
            paragraphStyle: { namedStyleType: heading ? `HEADING_${heading}` : "NORMAL_TEXT" },
            fields: "namedStyleType",
          },
        };
      }),
  },
  {
    // A list item's level and kind, and which list it's in: each item continues the list of the item before
    // it, or starts another, as the docmd says.
    same: sameList,
    differs: (ps, k) => {
      const p = ps[k] as Paragraph;
      const before = ps[k - 1];
      if (!sameList(p.current, p.desired)) return true;
      if (!before || !p.desired.list) return false;
      const joins = before.desired.list?.id === p.desired.list.id;
      return joins !== (!!p.current.list && before.current.list?.id === p.current.list.id);
    },
    // No request moves an item between lists or changes its level, so the lists involved are made again: all
    // the items of the doc's lists and of the docmd's lists that hold a changed item.
    involves: (ps, changed, suggest) => {
      if (suggest) return changed;
      const set = new Set(changed);
      for (let size = 0; size !== set.size; ) {
        size = set.size;
        const current = new Set([...set].map((k) => ps[k]?.current.list?.id));
        const desired = new Set([...set].map((k) => ps[k]?.desired.list?.id));
        ps.forEach((p, k) => {
          if ((p.current.list && current.has(p.current.list.id)) || (p.desired.list && desired.has(p.desired.list.id)))
            set.add(k);
        });
      }
      return [...set].sort((x, y) => x - y);
    },
    // Bullets go from the items, then each list is made again with createParagraphBullets, which sets each
    // item's level from the tabs before it (and removes them).
    change: (ps, ks, where, suggest) => {
      if (suggest) return suggestLists(ps, ks, where);
      const out: Request[] = [];
      // Without its bullet, an item keeps its indent, which createParagraphBullets would count as levels.
      const unbullet = (startIndex: number, endIndex: number) => {
        const range = where({ startIndex, endIndex });
        out.push(
          { deleteParagraphBullets: { range } },
          { updateParagraphStyle: { range, paragraphStyle: {}, fields: "indentStart,indentFirstLine" } },
        );
      };
      for (const run of runs(ks.filter((k) => ps[k]?.current.list)))
        unbullet(ps[run[0] as number]?.end ?? 0, (ps[run.at(-1) as number]?.end ?? 0) + 1);
      const lists = new Map<string, number[]>();
      for (const k of ks) {
        const id = ps[k]?.desired.list?.id;
        if (id !== undefined) lists.set(id, [...(lists.get(id) ?? []), k]);
      }
      for (const items of lists.values()) {
        const list = items.map((k) => ps[k] as Paragraph);
        if (runs(items).length > 1) return LIST_GAP;
        const ordered = list[0]?.desired.list?.ordered;
        if (list.some((p) => p.desired.list?.ordered !== ordered)) return MIXED_LIST;
        // Paragraphs docmd doesn't show between items (empty ones) get bullets with the list, which then come
        // off again: the items stay one list.
        const gaps: [number, number][] = [];
        for (const [m, p] of list.entries()) {
          const before = list[m - 1];
          if (!before) continue;
          if (p.start === undefined) return LIST_GAP;
          if (p.start > before.end + 1) gaps.push([before.end + 1, p.start]);
        }
        let tabs = 0;
        for (const p of [...list].reverse()) {
          const level = p.desired.list?.level ?? 0;
          if (!level) continue;
          if (p.start === undefined) return LIST_GAP;
          out.push({ insertText: { location: where({ index: p.start }), text: "\t".repeat(level) } });
          tabs += level;
        }
        const first = list[0] as Paragraph;
        const last = list.at(-1) as Paragraph;
        out.push({
          createParagraphBullets: {
            range: where({ startIndex: first.start ?? first.end, endIndex: last.end + tabs + 1 }),
            bulletPreset: ordered ? "NUMBERED_DECIMAL_ALPHA_ROMAN" : "BULLET_DISC_CIRCLE_SQUARE",
          },
        });
        // (The tabs are gone again.)
        for (const [start, end] of gaps) unbullet(start, end);
      }
      return out;
    },
  },
];

/**
 * As suggestions, Docs doesn't remake a list: bullets on items that have them stay, and a tab before one stays
 * in its text. So items can lose their bullets; a paragraph can get one, which joins the list of the item
 * right before it at its level (or starts a list); and a list at the top level can change its kind, as a
 * whole. A level can't change.
 */
function suggestLists(ps: Paragraph[], ks: number[], where: Where): Request[] | string {
  const out: Request[] = [];
  const range = (run: number[]) =>
    where({ startIndex: ps[run[0] as number]?.end, endIndex: (ps[run.at(-1) as number]?.end ?? 0) + 1 });
  const preset = (p: Paragraph) =>
    p.desired.list?.ordered ? "NUMBERED_DECIMAL_ALPHA_ROMAN" : "BULLET_DISC_CIRCLE_SQUARE";
  const changed = new Set(ks);
  for (const k of ks) {
    const p = ps[k] as Paragraph;
    if (p.current.list && p.desired.list) {
      // A whole list, all at the top level, changing its kind.
      const id = p.current.list.id;
      const items = ps.flatMap((q, m) => (q.current.list?.id === id ? [m] : []));
      const kind = items.every((m) => {
        const q = ps[m] as Paragraph;
        return changed.has(m) && q.current.list?.level === 0 && q.desired.list?.level === 0;
      });
      if (!kind || runs(items).length > 1) return SUGGEST_LIST;
    } else if (p.desired.list) {
      // A paragraph that gets a bullet joins the list of the item right before it, at that item's level;
      // after anything else, it starts a list.
      const before = ps[k - 1];
      const after = before?.end !== undefined && p.start === before.end + 1 ? before.desired.list : undefined;
      const joins = before?.desired.list?.id === p.desired.list.id;
      // (One the edit adds doesn't join: it can get its bullet from the item it's split off instead.)
      const level = after?.level === p.desired.list.level && after.ordered === p.desired.list.ordered;
      if (joins ? !level || p.added : after || p.desired.list.level > 0) return SUGGEST_LIST;
    }
  }
  for (const run of runs(
    ks,
    (k) => `${!!ps[k]?.current.list}${!!ps[k]?.desired.list}${ps[k]?.desired.list?.ordered}`,
  )) {
    const first = ps[run[0] as number] as Paragraph;
    if (first.current.list) out.push({ deleteParagraphBullets: { range: range(run) } });
    if (first.desired.list) out.push({ createParagraphBullets: { range: range(run), bulletPreset: preset(first) } });
  }
  return out;
}

const SUGGEST_LIST =
  "as a suggestion, a list item's level can't change, nor can an item move between lists (Docs doesn't " +
  "suggest those through its API). Suggested, items can lose their bullets; a paragraph can become an item " +
  "at the level of the item right before it, or start a list; and a top-level list can change between " +
  "bullets and numbers. Otherwise make the change directly (without CriticMarkup), if the user asked for that.";

const LIST_GAP =
  "this change of list structure would make a list again around a table, or around a paragraph that isn't in " +
  "the list. Change the list's text, or move what's in it first.";
const MIXED_LIST =
  "a list with both bullets and numbers (at different levels) can't be made again, which changing its " +
  "structure needs: keep its items' levels and kinds, and change their text.";
