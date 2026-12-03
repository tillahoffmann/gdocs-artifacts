// Planning edits offline, on the captured fixture doc (see render.test.ts).
import { readFileSync } from "node:fs";
import type { docs_v1 } from "googleapis";
import { expect, test } from "vitest";
import { adopt } from "../src/actions.js";
import { comparable, load, parse, toDocmd } from "../src/docmd.js";
import { applyEdits, planEdit, threadsOf } from "../src/edit.js";
import { type Atom, threadKey } from "../src/ir.js";
import { type Problem, plan } from "../src/plan.js";
import { docOf } from "./docs.js";
import type { Doc } from "./helpers.js";

/** Atoms as docmd, for the planner's messages. */
const asDocmd = (atoms: Atom[]) => comparable([{ id: "", atoms }]).trim();
const doc = JSON.parse(readFileSync(new URL("fixtures/doc.json", import.meta.url), "utf8")) as Doc;
// Edits apply to docmd with open threads inline, as read shows it.
const { segments } = load(doc);
const footnotes = segments.slice(1).map((s) => s.id);
const basis = toDocmd(segments);
const known = threadsOf(segments);

/** Plans the doc's docmd replaced by `markdown`, as the edit tool does. */
const planFor = (markdown: string, allowDetach = false) =>
  planEdit(doc, { edits: [{ old: basis, new: markdown }], allowDetach });
const replace = (old: string, next: string) => {
  expect(basis).toContain(old);
  return planFor(basis.replace(old, next));
};

test("docmd parses back to what it was rendered from", () => {
  // (Who made a suggestion is the doc's, not the docmd's: parsed, it's no one.)
  expect(toDocmd(parse(basis, footnotes), {})).toBe(basis.replace(/\{>>@[^:<]*<<\}/g, ""));
  const { batch, problems } = planFor(basis);
  expect({ batch, problems }).toEqual({ batch: [], problems: [] });
});

test("replacing a word", () => {
  expect(replace("Bold with a", "Bold with one").requests).toEqual([
    { insertText: { location: { index: 309 }, text: "one" } },
    { deleteContentRange: { range: { startIndex: 308, endIndex: 309 } } },
  ]);
});

const codes = (p: { problems: Problem[] }) => p.problems.map((x) => x.code);

const THREAD = "doco.p09L3euGEQOxA40zwaHU6A";
const POSTS = "{>>@Test User: Which workspaces first?<<}{>>@Test User: EU first, then US.<<}";
const ANCHORED = `{==ship to all workspaces==}${POSTS}`;

test("commented text can be edited, but removing all of it needs allowDetach", () => {
  expect(replace("ship to all workspaces", "ship everywhere").problems).toEqual([]);
  // Docs keeps text inserted at an anchor's edge out of it: a replaced last word goes in before the old one, and
  // text added at either edge is refused.
  const [insert, remove] = replace("workspaces==}", "regions==}").requests;
  const at = insert?.insertText?.location?.index ?? 0;
  expect(remove?.deleteContentRange?.range?.startIndex).toBe(at + "regions".length);
  expect(codes(replace("workspaces==}", "workspaces too==}"))).toEqual(["comments_read_only"]);
  expect(codes(replace("{==ship", "{==now ship"))).toEqual(["comments_read_only"]);
  const replaced = basis.replace("ship to all workspaces", "go everywhere");
  expect(codes(planFor(replaced))).toEqual(["anchors_affected"]);
  expect(planFor(replaced, true).problems).toEqual([]);
  // With its markup, too: the thread stays, without its text.
  const removed = basis.replace(`${ANCHORED} `, "");
  expect(codes(planFor(removed))).toEqual(["anchors_affected"]);
  expect(planFor(removed, true).outcome).toEqual(['The comment on "ship to all workspaces" stays, without its text.']);
});

/** Plans edits of the docmd as the edit tool does, comments and pending suggestions included. */
const editing = (old: string, next: string) => {
  expect(basis).toContain(old);
  return planEdit(doc, { edits: [{ old, new: next }] });
};

test("comments are added, replied to and resolved through edits, and otherwise read-only", () => {
  // A new comment is on the highlighted text before it; the rest of the edit is planned without it.
  const added = editing("in Q3", "in {==Q3==}{>>Why *Q3*\\}?<<}");
  expect(added.comments.map((c) => [c.content, c.on.map((a) => a.key).join("")])).toEqual([["Why *Q3*}?", "Q3"]]);
  expect(added.batch).toEqual([]);
  expect(codes(editing("in Q3", "in Q3{>>why?<<}"))).toEqual(["comments_read_only"]);
  // A new comment is the user's: it can't say it's someone else's.
  expect(codes(editing("in Q3", "in {==Q3==}{>>@Ann: Why?<<}"))).toEqual(["comments_read_only"]);
  // A reply is a comment after the thread's last, and several are several.
  const thread = POSTS;
  const reply = (content: string) => ({ addCommentReply: { commentId: THREAD, post: { content } } });
  expect(editing(thread, `${thread}{>>Agreed\\}.<<}`).batch).toEqual([reply("Agreed}.")]);
  expect(editing(`${thread} in Q3`, `${thread}{>>One.<<}{>>Two.<<} in Q3`).batch).toEqual([
    reply("One."),
    reply("Two."),
  ]);
  const last = "{>>@Test User: EU first, then US.<<}";
  expect(editing(last, `${last}{>>Ok.<<}`).batch).toEqual([reply("Ok.")]);
  // Read before the last reply came in: a reply still goes after it, and resolving takes it along.
  const stale = thread.replace(last, "");
  expect(planEdit(doc, { edits: [{ old: stale, new: `${stale}{>>Ok.<<}` }] }).batch).toEqual([reply("Ok.")]);
  expect(
    planEdit(doc, { edits: [{ old: `{==ship to all workspaces==}${stale}`, new: "ship to all workspaces" }] }).batch,
  ).toEqual([{ addCommentReply: { commentId: THREAD, post: { commentAction: "RESOLVE" } } }]);
  expect(codes(editing("in Q3", "in {==Q3==}{>>New.<<}{>>Reply.<<}"))).toEqual(["comments_read_only"]);
  // Removing a thread's markup resolves it; text edits can come with that.
  expect(editing(ANCHORED, "send to all workspaces").batch).toEqual([
    { insertText: { location: { index: 438 }, text: "send" } },
    { deleteContentRange: { range: { startIndex: 434, endIndex: 438 } } },
    { addCommentReply: { commentId: THREAD, post: { commentAction: "RESOLVE" } } },
  ]);
  // Moving an anchor, or dropping part of a thread's markup.
  expect(codes(replace("{==ship to", "ship {==to"))).toContain("comments_read_only");
  expect(codes(editing(ANCHORED, "{==ship to all workspaces==}"))).toEqual(["comments_read_only"]);
  // What a thread says can't change: not a comment's text, and no comment can go but with all of it.
  for (const changed of [
    ANCHORED.replace("EU first", "US first"),
    ANCHORED.replace("{>>@Test User: EU first, then US.<<}", ""),
  ])
    expect(() => applyEdits(basis, [{ old: ANCHORED, new: changed }], known)).toThrow(/^comments_read_only:/);
  expect(codes(editing(ANCHORED, ANCHORED.replace("{>>@Test User: Which", "{>>@Test User: When")))).toEqual([
    "comments_read_only",
  ]);
  // Old from before a reply came in still matches, and the thread stays as it is.
  const before = ANCHORED.replace("{>>@Test User: EU first, then US.<<}", "");
  expect(applyEdits(basis, [{ old: `${before} in Q3`, new: `${before} in Q4` }], known)).toContain(
    `{==ship to all workspaces==}${threadKey(THREAD)} in Q4`,
  );
});

test("a footnote goes with its reference, and with it the comments in it", () => {
  const unreferenced = basis.replace("footnote[^1]", "footnote");
  expect(codes(planFor(unreferenced))).toEqual(["anchors_affected"]);
  expect(planFor(unreferenced, true).problems).toEqual([]);
});

test("insertions at one index go in in order", () => {
  // Around a thread's end: "!" before it, "," after it.
  expect(basis).toContain("workspaces==}");
  const { requests } = planFor(basis.replace("workspaces==}", "workspaces!==}").replace("<<} in Q3", "<<}, in Q3"));
  expect(requests.map((r) => r.insertText?.text)).toEqual([",", "!"]);
  expect(new Set(requests.map((r) => r.insertText?.location?.index)).size).toBe(1);
});

test("pending suggestions are accepted or rejected by removing their markup, and otherwise can't be edited", () => {
  const choices = (old: string, next: string) => {
    const r = editing(old, next);
    expect(r.problems).toEqual([]);
    return r.batch;
  };
  const deletion = "{--really --}";
  const restyled = "{~~important~>**important**~~}";
  expect(choices(deletion, "")).toEqual([{ acceptSuggestion: { suggestionId: "suggest.kofj33at3kam" } }]);
  expect(choices(deletion, "really ")).toEqual([{ rejectSuggestion: { suggestionId: "suggest.kofj33at3kam" } }]);
  expect(choices(restyled, "**important**")).toEqual([{ acceptSuggestion: { suggestionId: "suggest.lelfozq0mw3i" } }]);
  expect(choices(restyled, "important")).toEqual([{ rejectSuggestion: { suggestionId: "suggest.lelfozq0mw3i" } }]);
  // The rest is planned on the doc as it is once they're accepted or rejected: "important" is at 529-538 once
  // "really " (529-536) is gone, and "seat" at 483 once "$20" (475-478) is.
  expect(choices(`${deletion}${restyled}`, `${restyled} indeed`)).toEqual([
    { acceptSuggestion: { suggestionId: "suggest.kofj33at3kam" } },
    { insertText: { location: { index: 538 }, text: " indeed" } },
  ]);
  // (A change's author goes with it, or is left out.)
  expect(choices("{~~$20~>$25~~}{>>@Test User<<} per seat", "$25 per {~~seat~>user~~}")).toEqual([
    { acceptSuggestion: { suggestionId: "suggest.2cmsco9u7wix" } },
    { insertText: { location: { index: 487 }, text: "user" } },
    { deleteContentRange: { range: { startIndex: 483, endIndex: 487 } } },
  ]);
  // A change's author can go with its markup, or stay.
  expect(choices("{~~$20~>$25~~}{>>@Test User<<}", "$25")).toEqual([
    { acceptSuggestion: { suggestionId: "suggest.2cmsco9u7wix" } },
  ]);
  expect(choices("{~~$20~>$25~~}", "$20")).toEqual([{ rejectSuggestion: { suggestionId: "suggest.2cmsco9u7wix" } }]);
  // Neither accepted nor rejected, or edited.
  expect(codes(editing(restyled, "*important*"))).toEqual(["anchors_affected"]);
  expect(codes(replace("$25~~}", "$30~~}"))).toEqual(["anchors_affected"]);
  expect(codes(replace(restyled, restyled.replace("**important**", "*important*")))).toEqual(["anchors_affected"]);
});

test("suggestions are written in CriticMarkup, and go where it puts them", () => {
  const suggest = (old: string, next: string) => {
    const r = replace(old, next);
    if (r.requests.length) expect(r.suggest).toBe(true);
    return r;
  };
  // A replace reads as written: the old text first, or the new.
  expect(suggest("Bold with a", "Bold with {~~a~>one~~}").requests).toEqual([
    { insertText: { location: { index: 309 }, text: "one" } },
    { deleteContentRange: { range: { startIndex: 308, endIndex: 309 } } },
  ]);
  expect(suggest("Bold with a", "Bold with {++one++}{--a--}").requests).toEqual([
    { insertText: { location: { index: 308 }, text: "one" } },
    { deleteContentRange: { range: { startIndex: 311, endIndex: 312 } } },
  ]);
  expect(suggest("Bold with a", "Bold with {~~a~>**a**~~}").requests).toEqual([
    { updateTextStyle: { range: { startIndex: 308, endIndex: 309 }, textStyle: { bold: true }, fields: "bold" } },
  ]);
  // A whole paragraph, with its break.
  expect(suggest("Spaces at both edges.", "{--Spaces at both edges.--}").requests).toEqual([
    { deleteContentRange: { range: { startIndex: 332, endIndex: 355 } } },
  ]);
  // At a comment's end, new text goes in first or it would fall outside the comment.
  expect(codes(suggest("all workspaces==}", "all {~~workspaces~>regions~~}==}"))).toEqual(["comments_read_only"]);
  expect(suggest("all workspaces==}", "all {++regions++}{--workspaces--}==}").problems).toEqual([]);
  // A heading level, as a change of the paragraph's Markdown.
  expect(suggest("\n\nBold with a", "\n\n{++## ++}Bold with a").requests.map((r) => Object.keys(r)[0])).toEqual([
    "updateParagraphStyle",
  ]);
});

test("changes outside CriticMarkup are made directly, and the suggestions once they're written", () => {
  const direct = replace("Bold with a", "Bold with one");
  expect([direct.suggest, direct.later]).toEqual([false, false]);
  expect(direct.requests).toEqual([
    { insertText: { location: { index: 309 }, text: "one" } },
    { deleteContentRange: { range: { startIndex: 308, endIndex: 309 } } },
  ]);
  expect(replace("\n\nBold with a", "\n\n# Bold with a").requests.map((r) => Object.keys(r)[0])).toEqual([
    "updateParagraphStyle",
  ]);
  // Both: the direct changes first; the suggestions are planned on the doc as they leave it.
  const both = replace("Bold with a", "Bold {++big ++}with one");
  expect([both.problems, both.suggest, both.later]).toEqual([[], false, true]);
  expect(both.requests).toEqual(direct.requests);
});

test("edits create chips", () => {
  expect(replace("Chips:", "Chips: {{date:2027-01-01}}").batch).toEqual([
    { insertDate: { location: { index: 380 }, dateElementProperties: { timestamp: "2027-01-01T12:00:00Z" } } },
    { insertText: { location: { index: 381 }, text: " " } },
  ]);
});

test("a chip goes in between the text around it, as one of the tab's", () => {
  const d = docOf([{ parts: [{ text: "hello world" }] }]);
  const tab = d.tabs?.[0]?.documentTab as docs_v1.Schema$DocumentTab;
  tab.dropdownDefinitions = {
    "kix.dd1": {
      dropdownDefinitionId: "kix.dd1",
      dropdownDefinitionProperties: {
        title: "Status",
        options: [
          { optionId: "dropdownItem.a1", displayValue: "Done" },
          { optionId: "dropdownItem.b2", displayValue: "Open" },
        ],
      },
    },
  };
  const edit = (chips: string) => planEdit(d, { edits: [{ old: "hello world", new: `hello {++${chips} ++}world` }] });
  expect(edit("a @[Ann](mailto:ann@example.com) and {{link:https://example.com/a\\|b|Title}}").batch).toEqual([
    { insertText: { location: { index: 7 }, text: "a " } },
    { insertPerson: { location: { index: 9 }, personProperties: { email: "ann@example.com" } } },
    { insertText: { location: { index: 10 }, text: " and " } },
    { insertRichLink: { location: { index: 15 }, richLinkProperties: { uri: "https://example.com/a|b" } } },
    { insertText: { location: { index: 16 }, text: " " } },
  ]);
  expect(edit("{{dropdown:Status=Open}}").batch[0]).toEqual({
    insertDropdown: { location: { index: 7 }, dropdownDefinitionId: "kix.dd1", selectedOptionId: "dropdownItem.b2" },
  });
  expect(edit("{{date:2026-12-24T09:30:00Z}}").batch[0]).toEqual({
    insertDate: {
      location: { index: 7 },
      dateElementProperties: { timestamp: "2026-12-24T09:30:00.000Z", timeFormat: "TIME_FORMAT_HOUR_MINUTE" },
    },
  });
  for (const chip of ["{{dropdown:Status=Nope}}", "{{date:soon}}", "{{opaque:x:1}}"])
    expect(codes(edit(chip))).toEqual(["unsupported_edit"]);
});

test("a run of spaces shows as one, and goes with it", () => {
  const d = docOf([{ parts: [{ text: "one  \t two" }] }]);
  expect(toDocmd(load(d).segments)).toBe("one two\n\nend\n");
  const edit = (next: string) => planEdit(d, { edits: [{ old: "one two", new: next }] }).requests;
  expect(edit("two")).toEqual([{ deleteContentRange: { range: { startIndex: 1, endIndex: 8 } } }]);
  expect(edit("one")).toEqual([{ deleteContentRange: { range: { startIndex: 4, endIndex: 11 } } }]);
});

test("a line ending within a paragraph is a space", () => {
  expect(replace("Bold with a", "Bold\nwith a").requests).toEqual([]);
});

// ---- Content the fixture doesn't have ----

/** Plans `edit` of the doc's docmd as the edit tool does, with `mine` the user's own suggestions. */
const planOn = (d: Doc, edit: (docmd: string) => string = (s) => s, suggest = false, mine: string[] = []) => {
  const { segments, threads } = load(d);
  const docmd = toDocmd(segments);
  const edited = parse(
    applyEdits(edit(docmd), [], threadsOf(segments)),
    segments.slice(1).map((s) => s.id),
  );
  const { requests, problems } = plan(segments, adopt(segments, edited), {
    suggest,
    threads: threads.map((t) => ({ id: t.comment.commentId ?? "", quote: "", ranges: t.ranges })),
    allowDetach: false,
    mine,
    docmd: asDocmd,
  });
  return { docmd, requests, problems };
};

test("content without a direct Markdown form parses back to what it was rendered from", () => {
  const date = (style: docs_v1.Schema$TextStyle) => ({
    style,
    element: { dateElement: { dateElementProperties: { timestamp: "2026-12-01T00:00:00Z" } } },
  });
  const link = { element: { richLink: { richLinkProperties: { uri: "https://drive.google.com/x", title: "a|b" } } } };
  const d = docOf([
    // Line breaks before a chip and at the paragraph's end; chips in bold and code.
    { parts: [{ text: "a\u000b" }, date({}), { text: " b\u000b" }] },
    {
      parts: [
        { text: "x", style: { bold: true } },
        date({ bold: true }),
        date({ weightedFontFamily: { fontFamily: "Roboto Mono" } }),
      ],
    },
    // A suggested deletion of a suggested insertion, and strikethrough in a suggested replace.
    { parts: [{ text: "a" }, { text: "bc", ins: "s1" }, { text: "d", ins: "s1", del: "s2" }] },
    {
      parts: [
        { text: "old", style: { strikethrough: true }, del: "s3" },
        { text: "new", ins: "s3" },
      ],
    },
    // Style suggestions: bold on text with spaces at its edges, and one docmd can't show; a replace of text
    // with the same text.
    { parts: [{ text: "a" }, { text: " b ", restyle: ["s4", { bold: true }] }, { text: "c" }] },
    { parts: [{ text: "pq", restyle: ["s6", { underline: true }] }] },
    {
      parts: [
        { text: "x", del: "s5" },
        { text: "x", ins: "s5" },
      ],
    },
    // A literal "@" before a mailto link.
    { parts: [{ text: "@" }, { text: "Bob", style: { link: { url: "mailto:bob@example.com" } } }] },
    // A list that skips a level.
    { parts: [{ text: "one" }], level: 0 },
    { parts: [{ text: "three" }], level: 2 },
    // "|" in a cell: in a chip's title and a comment.
    { cells: [[{ text: "c", comment: "x|y" }, link]] },
  ]);
  const { docmd, ...result } = planOn(d);
  expect(docmd).toBe(String.raw`a<br>{{date:2026-12-01}} b<br>

**x{{date:2026-12-01}}**{{date:2026-12-01}}

a{++bc{--d--}++}

{~~~~old~~~>new~~}

a {~~b~>**b**~~} c

pq

{--x--}{++x++}

\@[Bob](mailto:bob@example.com)

- one
  - - three

| {==c==}{>>@Ann: x\|y<<}{{link:https://drive.google.com/x\|a\|b}} |
| - |

end
`);
  expect(result).toEqual({ requests: [], problems: [] });
});

test("a pending paragraph style suggestion is a change of the paragraph's line, and keeps its paragraph break", () => {
  const d = docOf([{ parts: [{ text: "Title" }], suggested: "s1" }, { parts: [{ text: "body" }] }]);
  const line = "{~~Title~>## Title~~}";
  const { docmd, problems } = planOn(d, (s) => s.replace(`${line}\n\nbody`, `${line} body`), true);
  expect(docmd).toContain(`${line}\n\nbody`);
  expect(problems.map((p) => p.code)).toEqual(["anchors_affected"]);
  // Accepted or rejected like any other: by writing the line it suggests, or the line as it is.
  const choose = (next: string) => planEdit(d, { edits: [{ old: line, new: next }] }).batch;
  expect(choose("## Title")).toEqual([{ acceptSuggestion: { suggestionId: "s1" } }]);
  expect(choose("Title")).toEqual([{ rejectSuggestion: { suggestionId: "s1" } }]);
});

test("a new list item joins its list, at any level, which makes the list again (directly)", () => {
  const items = (...levels: number[]) => docOf(levels.map((level, k) => ({ parts: [{ text: `item${k}` }], level })));
  const add = (s: string) => s.replace(/(- item1\n)/, "$1- {++new++}\n");
  // After an item at its level, it joins the list.
  expect(planOn(items(0, 0), add, true).requests).toEqual([{ insertText: { location: { index: 12 }, text: "\nnew" } }]);
  // After a nested item, at a level above it: no request changes an item's level, so the list is made again,
  // with each item's level the number of tabs before it. As a suggestion, Docs doesn't make a list again: the
  // new item would join at the nested item's level.
  expect(codes(planOn(items(0, 1), add, true))).toEqual(["unsupported_edit"]);
  const rebuilt = [
    { insertText: { location: { index: 13 }, text: "new\n" } },
    { deleteParagraphBullets: { range: { startIndex: 6, endIndex: 13 } } },
    {
      updateParagraphStyle: {
        range: { startIndex: 6, endIndex: 13 },
        paragraphStyle: {},
        fields: "indentStart,indentFirstLine",
      },
    },
    { insertText: { location: { index: 7 }, text: "\t" } },
    { createParagraphBullets: { range: { startIndex: 1, endIndex: 18 }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
  ];
  expect(planOn(items(0, 1), (s) => add(s).replace("{++new++}", "new")).requests).toEqual(rebuilt);
  // An item moves into the list next to it.
  const two = docOf([
    { parts: [{ text: "a" }], level: 0 },
    { parts: [{ text: "b" }], level: 0, list: "other" },
  ]);
  expect(planOn(two, (s) => s.replace("- a\n\n* b", "- a\n- b")).requests).toEqual([
    { deleteParagraphBullets: { range: { startIndex: 2, endIndex: 5 } } },
    {
      updateParagraphStyle: {
        range: { startIndex: 2, endIndex: 5 },
        paragraphStyle: {},
        fields: "indentStart,indentFirstLine",
      },
    },
    { createParagraphBullets: { range: { startIndex: 1, endIndex: 5 }, bulletPreset: "BULLET_DISC_CIRCLE_SQUARE" } },
  ]);
  // A list with bullets at one level and numbers at another can't be made again.
  expect(codes(planOn(items(0, 1), (s) => s.replace("  - item1", "   1. item1")))).toEqual(["unsupported_edit"]);
});

test("new code inside a comment widened to a code span is in it; text at its real edge isn't", () => {
  const code = { weightedFontFamily: { fontFamily: "Roboto Mono" } };
  const d = docOf([
    {
      parts: [
        { text: "x " },
        { text: "a", style: code },
        { text: "b", style: code, comment: "Hm" },
        { text: "c", style: code },
      ],
    },
  ]);
  const edit = (to: string) => planOn(d, (s) => s.replace("{==`abc`==}", to), true);
  expect(codes(edit("{=={~~`abc`~>`qabc`~~}==}"))).toEqual([]);
  expect(codes(edit("{=={~~`abc`~>`abcq`~~}==}"))).toEqual([]);
  expect(codes(edit("{=={++q++}`abc`==}"))).toEqual(["comments_read_only"]);
});

test("a new suggestion can't touch one of the user's own, which it would join", () => {
  const d = docOf([{ parts: [{ text: "all " }, { text: "paid ", ins: "s1" }, { text: "workspaces" }] }]);
  const add = (s: string) => s.replace("++}workspaces", "++}{++EU ++}workspaces");
  expect(codes(planOn(d, add, true, ["s1"]))).toEqual(["anchors_affected"]);
  // Someone else's suggestion stays separate.
  expect(planOn(d, add, true).problems).toEqual([]);
});

test("replies to a pending suggestion show after who made it, and a comment there replies to it", () => {
  const d = docOf([
    {
      parts: [
        { text: "a" },
        { text: "b", ins: "s1" },
        { text: "c", del: "s2" },
        { text: " d" },
        { text: "e", ins: "s3" },
      ],
    },
  ]);
  const by = (id: string, name: string, replies: [string, string][] = []) => ({
    suggestionId: id,
    headPost: { author: { displayName: name } },
    replies: replies.map(([n, content]) => ({ author: { displayName: n }, content })),
  });
  (d as { suggestions?: unknown[] }).suggestions = [
    by("s1", "Ann Kim", [["Bob", "Why?"]]),
    by("s2", "Ann Kim", [["Ann Kim", "Typo"]]),
    by("s3", "Bob"),
  ];
  const docmd = toDocmd(load(d).segments);
  expect(docmd).toContain("a{++b++}{--c--}{>>@Ann Kim<<}{>>@Bob: Why?<<}{>>@Ann Kim: Typo<<} d{++e++}{>>@Bob<<}");
  const edit = (old: string, next: string) => planEdit(d, { edits: [{ old, new: next }] });
  expect(edit(docmd, docmd).batch).toEqual([]);
  expect(edit("Typo<<}", "Typo<<}{>>Agreed<<}").batch).toEqual([
    { addCommentReply: { suggestionId: "s2", post: { content: "Agreed" } } },
  ]);
  // After a new suggestion, it would reply to what doesn't exist yet; what's there can't be changed.
  expect(codes(edit(" d", " d{++x++}{>>why<<}"))).toEqual(["comments_read_only"]);
  expect(codes(edit("Typo<<}", "Typo!<<}"))).toEqual(["comments_read_only"]);
});
