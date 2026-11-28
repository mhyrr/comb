import { describe, expect, test } from "bun:test";
import { md, unlink } from "../page/ui/md";

const PR = "https://github.com/mhyrr/comb/pull/28";
const a = (url: string, label = url) => `<a href="${url}" target="_blank" rel="noreferrer">${label}</a>`;
const links = (html: string) => html.split("<a ").length - 1;

describe("bare URLs", () => {
  test("a URL in a sentence is a link that opens a new tab", () => {
    expect(md(`The PR is ${PR} now`)).toBe(`<p>The PR is ${a(PR)} now</p>`);
    expect(md("http://127.0.0.1:4799/a/maya")).toBe(`<p>${a("http://127.0.0.1:4799/a/maya")}</p>`);
  });

  test("trailing . , ) : and other sentence punctuation stay outside the link", () => {
    for (const tail of [".", ",", ")", ":", ";", "!", "?", ").", "...", "'", "]"]) {
      expect(md(`See ${PR}${tail}`)).toBe(`<p>See ${a(PR)}${tail}</p>`);
    }
    expect(md(`(see ${PR}) then`)).toBe(`<p>(see ${a(PR)}) then</p>`);
  });

  test("a ) that the URL opened stays in it", () => {
    const wiki = "https://en.wikipedia.org/wiki/Hive_(software)";
    expect(md(`(${wiki}).`)).toBe(`<p>(${a(wiki)}).</p>`);
  });

  test("a query keeps its &, escaped, even at the end", () => {
    expect(md("https://x.dev/s?a=1&b=2.")).toBe(`<p>${a("https://x.dev/s?a=1&amp;b=2")}.</p>`);
    expect(md("https://x.dev/s?a=1&")).toBe(`<p>${a("https://x.dev/s?a=1&amp;")}</p>`);
  });

  test("emphasis characters inside a URL are not emphasis", () => {
    for (const url of ["https://x.dev/_next_/a_b", "https://x.dev/*glob*/y", "https://x.dev/id_"]) {
      expect(md(`go to ${url} now`)).toBe(`<p>go to ${a(url)} now</p>`);
    }
  });

  test("inside bold and italics", () => {
    expect(md(`**${PR}**`)).toBe(`<p><strong>${a(PR)}</strong></p>`);
    expect(md(`**PR: ${PR}.** Done`)).toBe(`<p><strong>PR: ${a(PR)}.</strong> Done</p>`);
    expect(md(`*${PR}*`)).toBe(`<p><em>${a(PR)}</em></p>`);
    expect(md(`_${PR}_`)).toBe(`<p><em>${a(PR)}</em></p>`);
  });

  test("in list items, headings, quotes, table cells and soft-wrapped lines", () => {
    expect(md(`- PR: ${PR}\n- **${PR}**`)).toBe(`<ul><li>PR: ${a(PR)}</li><li><strong>${a(PR)}</strong></li></ul>`);
    expect(md(`1. ${PR}`)).toBe(`<ol><li>${a(PR)}</li></ol>`);
    expect(md(`## ${PR}`)).toBe(`<h2>${a(PR)}</h2>`);
    expect(md(`> ${PR}`)).toBe(`<blockquote><p>${a(PR)}</p></blockquote>`);
    expect(md(`| PR |\n|---|\n| ${PR} |`)).toContain(`<td>${a(PR)}</td>`);
    expect(md(`one\n${PR}`)).toBe(`<p>one<br>${a(PR)}</p>`);
  });

  test("a scheme alone, or one glued to a word, stays text", () => {
    expect(links(md("starts with https:// and http://."))).toBe(0);
    expect(links(md(`xhttps://x.dev`))).toBe(0);
    expect(links(md("ftp://x.dev javascript:alert(1) www.x.dev"))).toBe(0);
  });
});

describe("no second link", () => {
  test("a Markdown link is linked once", () => {
    expect(md(`[PR 28](${PR})`)).toBe(`<p>${a(PR, "PR 28")}</p>`);
    expect(md(`[${PR}](${PR})`)).toBe(`<p>${a(PR)}</p>`);
    expect(md(`**[see ${PR}](${PR})**, and ${PR}`)).toBe(`<p><strong>${a(PR, `see ${PR}`)}</strong>, and ${a(PR)}</p>`);
  });

  test("a Markdown link keeps emphasis and code in its label, not in its URL", () => {
    const url = "https://x.dev/_a_";
    expect(md(`[**the** \`doc\`](${url})`)).toBe(`<p>${a(url, "<strong>the</strong> <code>doc</code>")}</p>`);
  });
});

describe("code is not linked", () => {
  test("code spans", () => {
    expect(md(`run \`curl ${PR}\` then`)).toBe(`<p>run <code>curl ${PR}</code> then</p>`);
    expect(md(`${PR}\`x\``)).toBe(`<p>${a(PR)}<code>x</code></p>`);
  });

  test("fenced blocks, also unclosed and quoted", () => {
    for (const src of [`\`\`\`\n${PR}\n\`\`\``, `\`\`\`sh\n${PR}`, `> \`\`\`\n> ${PR}\n> \`\`\``]) {
      expect(links(md(src))).toBe(0);
      expect(md(src)).toContain(PR);
    }
  });
});

describe("escape first", () => {
  test("a quote or angle bracket ends the URL and stays escaped", () => {
    expect(md(`<${PR}>`)).toBe(`<p>&lt;${a(PR)}&gt;</p>`);
    expect(md(`"${PR}"`)).toBe(`<p>&quot;${a(PR)}&quot;</p>`);
    expect(md(`https://x.dev/"onmouseover="alert(1)`)).toBe(`<p>${a("https://x.dev/")}&quot;onmouseover=&quot;alert(1)</p>`);
    expect(md("https://x.dev/<script>")).toBe(`<p>${a("https://x.dev/")}&lt;script&gt;</p>`);
  });

  test("a NUL in the text cannot name a set-aside span", () => {
    expect(md("a \u00007\u0000 b")).toBe("<p>a 7 b</p>");
  });
});

test("unlink takes the anchors out and keeps the text, escaped as it was", () => {
  expect(unlink(md(`<a href="x"> **${PR}** [doc](${PR})`))).toBe(`<p>&lt;a href=&quot;x&quot;&gt; <strong>${PR}</strong> doc</p>`);
});
