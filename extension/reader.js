// Tandem page reader: turns a page into one compact, structured object for agents.
// Injected with chrome.scripting.executeScript({ files }) and then called as
// globalThis.__tandemReader.run(options). Must stay self-contained (no imports).
(() => {
  const VERSION = 1;

  // ==========================================================================
  // Utilities
  // ==========================================================================

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  // First match by selector priority (querySelector with a list returns document order instead).
  const pick = (root, ...sels) => { for (const s of sels) { const el = root.querySelector(s); if (el) return el; } return null; };

  // Screen-reader hints that leak into innerText on some sites.
  const SR_PHRASES = /(새 ?창 ?열림|새 ?창으로 열기|opens? in (a )?new (window|tab))/gi;

  function clean(s) {
    if (s == null) return "";
    return String(s)
      .replace(/ /g, " ")
      .replace(SR_PHRASES, " ")
      .split("\n").map((l) => l.replace(/[ \t\r\f\v]+/g, " ").trim()).join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  const cutText = (s, n) => (s && s.length > n ? s.slice(0, n) + "…" : s);
  const oneLine = (s) => clean(s).replace(/\s*\n\s*/g, " ");
  const text = (el) => (el ? clean(el.innerText ?? el.textContent) : "");

  // "1.7천" → 1700, "3.6만" → 36000, "2,270개" → 2270, "4.3K" → 4300, "1.2억" → 120000000
  function parseCount(s) {
    if (s == null) return undefined;
    const m = String(s).replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(천|만|억|[KkMmBb](?![a-z]))?/);
    if (!m) return undefined;
    const mult = { 천: 1e3, 만: 1e4, 억: 1e8, k: 1e3, m: 1e6, b: 1e9 }[(m[2] || "").toLowerCase()] || 1;
    return Math.round(parseFloat(m[1]) * mult);
  }

  function absUrl(href) {
    try { return new URL(href, location.href).href; } catch { return undefined; }
  }
  function host(href) {
    try { return new URL(href).hostname.replace(/^www\./, ""); } catch { return undefined; }
  }

  function visible(el) {
    if (!el || !el.isConnected) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
    const r = el.getBoundingClientRect();
    return r.width > 0 || r.height > 0;
  }

  // Drop empty values so the output stays small.
  function prune(v) {
    if (Array.isArray(v)) {
      const a = v.map(prune).filter((x) => x !== undefined);
      return a.length ? a : undefined;
    }
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) {
        const p = prune(x);
        if (p !== undefined) o[k] = p;
      }
      return Object.keys(o).length ? o : undefined;
    }
    if (v === "" || v === null || v === undefined || (typeof v === "number" && Number.isNaN(v))) return undefined;
    return v;
  }

  const DATE_RE = /(\d{4}[.\-/]\s?\d{1,2}[.\-/]\s?\d{1,2}\.?(?:\s?\d{1,2}:\d{2}(?::\d{2})?)?|\d{1,2}월\s?\d{1,2}일(?:\s?\d{1,2}:\d{2})?|\d+\s?(?:초|분|시간|일|주|개월|달|년)\s?전|\d+\s?(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\s+ago|어제|yesterday)/i;
  const findDate = (s) => (String(s).match(DATE_RE) || [])[0];

  // Screen-reader-only helpers ("새 창 열림", "opens in new window") pollute innerText.
  const SR_ONLY = /(^|[\s_-])(blind|sr-only|screen-reader|visually-hidden|visuallyhidden|a11y-hidden|hidden-text|u_hc|ir)($|[\s_-])/i;
  const NOISE_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "CANVAS", "IFRAME", "BUTTON", "SELECT", "INPUT", "TEXTAREA", "FORM", "NAV", "FOOTER", "HEADER", "ASIDE", "DIALOG"]);
  const NOISE_ROLES = /^(navigation|banner|contentinfo|complementary|search|menu|menubar|toolbar|dialog|alert|tablist)$/;
  const NOISE_NAME = /(^|[\s_-])(gnb|lnb|snb|nav|navi|navbar|menu|header|footer|sidebar|side_?bar|aside|breadcrumb|banner|ad|ads|advert|advertisement|sponsor|promo|cookie|consent|login|signin|account|profile_menu|notification|share|sns_?share|related_?ad|recommend_?ad|toolbar|skip|utility|util)($|[\s_-])/i;

  function isNoise(el) {
    if (NOISE_TAGS.has(el.tagName)) return true;
    const role = el.getAttribute("role");
    if (role && NOISE_ROLES.test(role)) return true;
    if (el.getAttribute("aria-hidden") === "true") return true;
    const name = (typeof el.className === "string" ? el.className : "") + " " + (el.id || "");
    return NOISE_NAME.test(name) || SR_ONLY.test(name);
  }

  const BLOCK = new Set(["P", "DIV", "SECTION", "ARTICLE", "LI", "UL", "OL", "TR", "TABLE", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE", "DD", "DT", "DL", "FIGURE", "FIGCAPTION", "BR", "HR", "MAIN", "TD", "TH"]);

  // innerText-like text for a subtree, skipping noise, hidden and screen-reader-only nodes.
  function readableText(root, { skip = isNoise } = {}) {
    const out = [];
    const walk = (node) => {
      if (node.nodeType === Node.TEXT_NODE) { out.push(node.nodeValue); return; }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node !== root && skip(node)) return;
      if (!visible(node) && node.tagName !== "BR") return;
      if (node.tagName === "IMG") { const alt = node.getAttribute("alt"); if (alt && alt.length > 3) out.push(/^[0-9a-f]{16,}$/i.test(alt) ? " [image] " : ` [image: ${alt}] `); return; }
      const block = BLOCK.has(node.tagName);
      if (block) out.push("\n");
      if (node.shadowRoot) node.shadowRoot.childNodes.forEach(walk);
      node.childNodes.forEach(walk);
      if (block) out.push("\n");
    };
    walk(root);
    return clean(out.join(""));
  }

  function meta(name) {
    const el = document.querySelector(`meta[property="${name}"], meta[name="${name}"]`);
    return el?.content?.trim() || undefined;
  }

  function jsonLd() {
    const out = [];
    for (const s of $$('script[type="application/ld+json"]')) {
      try {
        const v = JSON.parse(s.textContent);
        (Array.isArray(v) ? v : v["@graph"] || [v]).forEach((x) => out.push(x));
      } catch {}
    }
    return out;
  }

  // ==========================================================================
  // Scroll-and-collect for lazy or virtualized lists
  // ==========================================================================

  // Repeatedly reads the visible items and scrolls down. Items scrolled out of a
  // virtualized list are already captured by the time the DOM drops them.
  async function collect({ getItems, keyOf, parse, limit, seen = new Set(), startY, deadline, before }) {
    if (startY != null) { window.scrollTo(0, startY); await sleep(400); }
    if (before) await before();
    const items = [];
    let idle = 0;
    let done = false;
    while (items.length < limit && Date.now() < deadline) {
      let fresh = 0;
      for (const el of getItems()) {
        const key = keyOf(el);
        if (!key || seen.has(key)) continue;
        const item = parse(el);
        if (!item) continue;
        seen.add(key);
        items.push(item);
        fresh++;
        if (items.length >= limit) break;
      }
      if (items.length >= limit) break;
      const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      idle = fresh ? 0 : idle + 1;
      if (idle >= (atBottom ? 3 : 6)) { done = true; break; }
      window.scrollBy(0, Math.round(window.innerHeight * 0.85));
      await sleep(fresh ? 450 : 800);
    }
    return { items, done, endY: window.scrollY, seen };
  }

  function encodeCursor(o) {
    return btoa(unescape(encodeURIComponent(JSON.stringify(o)))).replace(/=+$/, "");
  }
  function decodeCursor(s) {
    try { return JSON.parse(decodeURIComponent(escape(atob(s)))); } catch { return null; }
  }
  // Keep a bounded list of keys already returned, so the next page skips them.
  const seenList = (set) => [...set].slice(-400);

  // ==========================================================================
  // Generic extraction
  // ==========================================================================

  const MAIN_HINT = /(^|[\s_-])(article|post|entry|content|contents|view|body|story|main|read|text|document|markdown)($|[\s_-])/i;
  const NEG_HINT = /(^|[\s_-])(comment|reply|cmt|sidebar|side|related|recommend|footer|header|nav|menu|widget|ad|ads|banner|popular|ranking|best_?list|list)($|[\s_-])/i;

  function ownTextLength(el) {
    let n = 0;
    for (const c of el.childNodes) if (c.nodeType === Node.TEXT_NODE) n += c.nodeValue.trim().length;
    return n;
  }
  function linkDensity(el) {
    const total = (el.innerText || "").length || 1;
    let links = 0;
    for (const a of el.querySelectorAll("a")) links += (a.innerText || "").length;
    return Math.min(1, links / total);
  }
  const nameOf = (el) => (typeof el.className === "string" ? el.className : "") + " " + (el.id || "");

  // Readability-style main content pick: text-bearing blocks vote for their ancestors.
  function findMainContent(doc = document) {
    const explicit = doc.querySelector('[itemprop="articleBody"], article .markdown-body, main article, article[class*="post"], [role="main"] article');
    const scores = new Map();
    const blocks = doc.body ? doc.body.querySelectorAll("p, div, td, pre, blockquote, li, span, section") : [];
    for (const el of blocks) {
      const own = ownTextLength(el);
      if (own < 25) continue;
      let skip = false;
      for (let a = el; a && a !== doc.body; a = a.parentElement) { if (isNoise(a)) { skip = true; break; } }
      if (skip) continue;
      const score = 1 + Math.min(own / 100, 3) + (el.textContent.match(/[,.。!?]/g) || []).length * 0.1;
      let node = el.parentElement;
      for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
        scores.set(node, (scores.get(node) || 0) + score / (depth + 1));
      }
      scores.set(el, (scores.get(el) || 0) + score);
    }
    let best = null, bestScore = 0;
    for (const [el, s] of scores) {
      const n = nameOf(el);
      let adj = s * (1 - linkDensity(el));
      if (MAIN_HINT.test(n) || el.tagName === "ARTICLE" || el.tagName === "MAIN") adj *= 1.3;
      if (NEG_HINT.test(n)) adj *= 0.5;
      if (adj > bestScore) { best = el; bestScore = adj; }
    }
    if (explicit && (!best || explicit.contains(best) || (explicit.innerText || "").length > 300)) return explicit;
    return best;
  }

  // A repeated-sibling group that looks like a list of results or posts.
  function findLists(root = document.body, { exclude = [] } = {}) {
    const candidates = [];
    for (const parent of root.querySelectorAll("*")) {
      if (parent.children.length < 3) continue;
      if (exclude.some((x) => x.contains(parent) || parent.contains(x))) continue;
      let noisy = false;
      for (let a = parent; a && a !== document.body; a = a.parentElement) { if (isNoise(a)) { noisy = true; break; } }
      if (noisy) continue;
      const groups = new Map();
      for (const c of parent.children) {
        if (!visible(c)) continue;
        const sig = c.tagName + "|" + (typeof c.className === "string" ? c.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
        if (!groups.has(sig)) groups.set(sig, []);
        groups.get(sig).push(c);
      }
      for (const members of groups.values()) {
        if (members.length < 3) continue;
        const withLink = members.filter((m) => m.querySelector("a[href]") || m.matches("a[href]"));
        if (withLink.length < members.length * 0.6) continue;
        const lens = members.map((m) => (m.innerText || "").trim().length);
        const avg = lens.reduce((a, b) => a + b, 0) / lens.length;
        if (avg < 15) continue;
        candidates.push({ parent, members, score: members.length * Math.min(avg, 300) });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const picked = [];
    for (const c of candidates) {
      if (picked.some((p) => p.parent.contains(c.parent) || c.parent.contains(p.parent))) continue;
      picked.push(c);
      if (picked.length >= 8) break;
    }
    return picked;
  }

  function listLabel(container) {
    for (let el = container, up = 0; el && up < 4; el = el.parentElement, up++) {
      for (let s = el.previousElementSibling, n = 0; s && n < 3; s = s.previousElementSibling, n++) {
        const h = s.matches("h1,h2,h3,h4,strong,[class*=title],[class*=heading]") ? s : s.querySelector("h1,h2,h3,h4,[class*=title],[class*=heading]");
        const t = h && [...new Set(oneLine(h.innerText).replace(/도움말|더보기|help/gi, "").split(" ").filter(Boolean))].join(" ");
        if (t && t.length <= 40) return t;
      }
    }
    return undefined;
  }

  // Generic item: title/link, source, date and snippet from a result-like block.
  function parseGenericItem(el) {
    const anchors = (el.matches("a[href]") ? [el] : $$("a[href]", el))
      .filter((a) => /^https?:/.test(a.href) && visible(a))
      .map((a) => ({ a, t: oneLine(readableText(a)) }))
      .filter((x) => x.t);
    const all = readableText(el);
    const date = findDate(all);
    // A card holding several headlines (news front pages): keep them all.
    const headlines = anchors.filter((x) => x.t.length >= 15 && !DATE_RE.test(x.t));
    const uniqHeadlines = headlines.filter((x, i) => headlines.findIndex((y) => y.a.href === x.a.href) === i);
    if (uniqHeadlines.length >= 3) {
      const label = anchors.find((x) => !uniqHeadlines.includes(x) && x.t.replace(DATE_RE, "").trim().length >= 2);
      const firstLine = oneLine(all.split("\n")[0]);
      return prune({
        source: label ? label.t.replace(DATE_RE, "").trim() : firstLine.length <= 30 ? firstLine : undefined,
        date,
        links: uniqHeadlines.slice(0, 8).map((x) => ({ title: x.t, url: x.a.href })),
      });
    }
    const leafTexts = $$("*", el)
      .filter((n) => n.children.length === 0 || ownTextLength(n) > 20)
      .map((n) => oneLine(readableText(n)))
      .filter((t) => t.length >= 30);
    const snippet = leafTexts.sort((a, b) => b.length - a.length)[0];
    // Title: a heading link if there is one, else the longest link that is not the snippet or a byline with a date.
    const heading = pick(el, "h1", "h2", "h3", "h4");
    let titleA = heading && (heading.closest("a[href]") || $("a[href]", heading));
    let title = heading ? oneLine(readableText(heading)) : undefined;
    if (!titleA || !title) {
      const pool = anchors.filter((x) => x.t !== snippet && x.t.length >= 4 && x.t.length <= 160 && !(DATE_RE.test(x.t) && x.t.length < 40));
      const best = pool.sort((a, b) => b.t.length - a.t.length)[0] || anchors[0];
      titleA = titleA || best?.a;
      title = title || best?.t;
    }
    if (!title) return null;
    const short = anchors.find((x) => x.a !== titleA && x.t.length <= 30 && x.t !== title && !/^\d+$/.test(x.t));
    return {
      title,
      url: titleA?.href,
      source: short ? short.t.replace(DATE_RE, "").trim() || undefined : undefined,
      date,
      snippet: snippet && snippet !== title ? snippet : undefined,
    };
  }

  function facets(items) {
    const domains = {};
    const dates = [];
    for (const it of items) {
      const h = it.url && host(it.url);
      if (h) domains[h] = (domains[h] || 0) + 1;
      const d = it.date && Date.parse(String(it.date).replace(/\.\s?/g, "-").replace(/-$/, ""));
      if (d) dates.push(d);
    }
    const top = Object.entries(domains).sort((a, b) => b[1] - a[1]).slice(0, 8);
    return prune({
      domains: top.length ? Object.fromEntries(top) : undefined,
      dateRange: dates.length ? [new Date(Math.min(...dates)).toISOString().slice(0, 10), new Date(Math.max(...dates)).toISOString().slice(0, 10)] : undefined,
    });
  }

  function genericComments(scope) {
    const holders = $$("[id*=comment i], [class*=comment i], [id*=reply i], [class*=reply i], [class*=cmt i]", scope)
      .filter((e) => visible(e) && e.children.length);
    for (const h of holders.sort((a, b) => b.querySelectorAll("*").length - a.querySelectorAll("*").length)) {
      const lists = findLists(h);
      if (!lists.length) continue;
      const items = lists[0].members.map((m) => {
        const t = readableText(m);
        if (!t) return null;
        const author = $("[class*=nick i], [class*=author i], [class*=name i], [class*=writer i], [class*=user i]", m);
        return { author: author ? oneLine(author.innerText) : undefined, date: findDate(t), text: t.slice(0, 1000) };
      }).filter(Boolean);
      if (items.length) return items;
    }
    return undefined;
  }

  function pageMeta() {
    const ld = jsonLd();
    const art = ld.find((x) => /Article|Posting|BlogPosting|NewsArticle|VideoObject|DiscussionForumPosting/.test(x["@type"]));
    return prune({
      siteName: meta("og:site_name"),
      description: meta("og:description") || meta("description"),
      published: meta("article:published_time") || art?.datePublished || art?.uploadDate,
      author: meta("author") || (typeof art?.author === "object" ? art.author.name : art?.author),
      lang: document.documentElement.lang || undefined,
    });
  }

  function genericRead(opts) {
    const doc = document;
    const main = findMainContent(doc);
    const mainText = main ? readableText(main) : "";
    const lists = findLists(doc.body, { exclude: main && mainText.length > 400 ? [main] : [] });
    const sections = lists.slice(0, 6).map((l) => ({
      label: listLabel(l.parent),
      items: l.members.map(parseGenericItem).filter(Boolean),
    })).filter((s) => s.items.length >= 3);
    const isArticle = mainText.length > 400 && (!sections.length || mainText.length > 0.5 * sections.reduce((n, s) => n + JSON.stringify(s).length, 0));
    const m = pageMeta();
    const h1 = $("h1");
    const out = {
      pageType: isArticle ? "post" : sections.length > 1 ? "index" : sections.length ? "list" : "generic",
      title: oneLine(h1?.innerText) || meta("og:title") || document.title,
      meta: m,
    };
    if (isArticle) {
      out.main = { author: m?.author, date: m?.published || findDate(mainText.slice(0, 400)), text: mainText, media: mediaIn(main) };
      const comments = genericComments(doc.body);
      if (comments) out.comments = { items: comments.slice(0, opts.comments) };
      out.related = sections.slice(0, 2);
    } else if (sections.length === 1) {
      out.items = sections[0].items;
      out.facets = facets(out.items);
    } else if (sections.length) {
      out.sections = sections;
    } else {
      out.main = { text: readableText(doc.body) };
    }
    return out;
  }


  // ==========================================================================
  // Media registry: images and videos get short ids (m1, m2…) that stay valid
  // while the page is open, so browser_view_media can fetch or capture them later.
  // ==========================================================================

  const MEDIA = (globalThis.__tandemMedia ||= { n: 0, byKey: new Map(), byId: new Map() });

  const lazySrc = (img) => img.getAttribute("data-lazy-src") || img.getAttribute("data-src") || img.getAttribute("data-original") || img.getAttribute("data-url") || "";
  // True while the element still shows a placeholder (blurred thumb, data: gif) instead of its real URL.
  const isPending = (img) => { const l = lazySrc(img); return !!l && absUrl(l) !== (img.currentSrc || img.src); };

  // Largest candidate from srcset/data-src, else the current source.
  function bestSrc(img) {
    const set = img.getAttribute("srcset") || img.getAttribute("data-srcset");
    if (set) {
      const c = set.split(/,\s+/).map((p) => { const [u, d] = p.trim().split(/\s+/); return { u, w: parseFloat(d) || 1 }; }).sort((a, b) => b.w - a.w)[0];
      if (c?.u) return absUrl(c.u);
    }
    const lazy = lazySrc(img);
    const src = img.currentSrc || img.getAttribute("src") || "";
    // Not-yet-loaded images show a tiny placeholder; the real URL is in a data- attribute.
    if (isPending(img)) return absUrl(lazy);
    return src && !src.startsWith("data:") ? absUrl(src) : lazy ? absUrl(lazy) : src;
  }

  const VIDEO_THUMB = /(amplify_video_thumb|ext_tw_video_thumb|tweet_video_thumb|\/vi(_webp)?\/[\w-]+\/(hq|mq|sd|maxres)default)/;
  // Ask image CDNs for the full-size version instead of the thumbnail the page shows.
  function fullSize(u) {
    if (/^https:\/\/pbs\.twimg\.com\/media\//.test(u)) return u.replace(/([?&]name=)\w+/, "$1large");
    return u;
  }

  const SKIP_IMG = /(dccon|프로필 사진|avatar|profile_images|profile[-_ ]?pic|emoji|icon|logo|sprite|spacer|pixel|badge|favicon)/i;

  function isContentImage(img) {
    if (img.closest("a[href*='/photo/'], [data-testid='tweetPhoto']")) return true;
    const lazy = isPending(img);
    const w = lazy ? +img.getAttribute("width") || 0 : img.naturalWidth || img.width || +img.getAttribute("width") || 0;
    const h = lazy ? +img.getAttribute("height") || 0 : img.naturalHeight || img.height || +img.getAttribute("height") || 0;
    if (w && h && (w < 100 || h < 60)) return false;
    if (!w && !h && !lazy && !img.getAttribute("srcset")) return false;
    const src = bestSrc(img);
    if (!src || src.startsWith("data:image/svg") || /\.svg(\?|$)/i.test(src)) return false;
    return !SKIP_IMG.test(src + " " + (img.className || "") + " " + (img.getAttribute("alt") || "").slice(0, 40));
  }

  function fmtTime(sec) {
    if (!isFinite(sec)) return undefined;
    sec = Math.floor(sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0");
  }

  // Alt text that is just a file name or hash says nothing about the image.
  function meaningfulAlt(a) {
    a = oneLine(a || "");
    if (!a || /^[0-9a-f]{16,}$/i.test(a) || /^[\w-]+\.(jpe?g|png|gif|webp|avif)$/i.test(a) && /\d{6,}|[0-9a-f]{12,}/i.test(a)) return undefined;
    return a.slice(0, 120);
  }

  // Register one element and return its compact reference.
  function mediaRef(el, extra = {}) {
    const video = el.tagName === "VIDEO";
    const src = video ? (el.currentSrc || el.getAttribute("src") || $("source", el)?.src || "") : fullSize(bestSrc(el));
    const poster = video ? el.getAttribute("poster") || undefined : undefined;
    const gif = video && (!!el.closest("[data-testid='videoComponent']")?.parentElement?.querySelector("[data-testid='gif']") || /tweet_video\//.test(src + poster) || extra.gif);
    const key = video ? (src && !src.startsWith("blob:") ? src : (poster || "") + "|" + (extra.ctx || location.href) + "|" + $$("video").indexOf(el)) : src;
    let rec = MEDIA.byKey.get(key);
    if (!rec) {
      rec = { id: "m" + ++MEDIA.n };
      MEDIA.byKey.set(key, rec);
      MEDIA.byId.set(rec.id, rec);
    }
    const placeholder = !video && isPending(el);
    const w = video ? el.videoWidth : (placeholder ? 0 : el.naturalWidth) || +el.getAttribute("width") || 0;
    const h = video ? el.videoHeight : (placeholder ? 0 : el.naturalHeight) || +el.getAttribute("height") || 0;
    Object.assign(rec, {
      kind: video ? (gif ? "gif" : "video") : "image",
      src, poster, page: location.href, ctx: extra.ctx,
      el: new WeakRef(el),
      alt: meaningfulAlt(el.getAttribute("alt") || el.getAttribute("aria-label")),
      // Where it was, so a virtualized list can be scrolled back to re-render it.
      y: el.ownerDocument === document ? el.getBoundingClientRect().top + scrollY : undefined,
      w, h,
      duration: video && isFinite(el.duration) ? el.duration : extra.duration,
    });
    return prune({ id: rec.id, kind: rec.kind, alt: rec.alt, size: w && h ? w + "x" + h : undefined, duration: rec.kind === "video" ? fmtTime(rec.duration) : undefined });
  }

  // Register media known from page data rather than an element (e.g. every slide of a carousel).
  function dataMediaRef({ kind, src, videoUrl, alt, w, h, duration, ctx }) {
    const key = videoUrl || src;
    if (!key) return null;
    let rec = MEDIA.byKey.get(key);
    if (!rec) {
      rec = { id: "m" + ++MEDIA.n };
      MEDIA.byKey.set(key, rec);
      MEDIA.byId.set(rec.id, rec);
    }
    Object.assign(rec, { kind, src, poster: kind !== "image" ? src : undefined, videoUrl, alt: alt ? oneLine(alt).slice(0, 160) : undefined, w, h, duration, ctx, page: location.href });
    return prune({ id: rec.id, kind, alt: rec.alt, size: w && h ? w + "x" + h : undefined, duration: kind === "video" ? fmtTime(duration) : undefined });
  }

  // All content images and videos under root (also offscreen and lazy ones), deduplicated.
  function mediaIn(root, extra = {}, max = 40) {
    if (!root) return undefined;
    const els = [...root.querySelectorAll("img, video")].filter((e) => e.tagName === "VIDEO" || isContentImage(e));
    // A video's poster image is often also an <img>; keep the video.
    const posters = new Set(els.filter((e) => e.tagName === "VIDEO").map((v) => v.getAttribute("poster")).filter(Boolean));
    const refs = [];
    const seen = new Set();
    for (const e of els) {
      if (e.tagName === "IMG" && posters.has(bestSrc(e))) continue;
      if (e.tagName === "IMG" && (e.closest("[data-testid='videoComponent'], [data-testid='videoPlayer']") || VIDEO_THUMB.test(bestSrc(e)))) continue;
      const r = mediaRef(e, extra);
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      refs.push(r);
      if (refs.length >= max) break;
    }
    return refs.length ? refs : undefined;
  }

  // Find the element again after a virtualized list (X) dropped it: scroll back to where it
  // was and match by source. Returns the original scroll position for restoreScroll.
  async function reviveMedia(ids) {
    const y0 = scrollY;
    let moved = false;
    for (const id of ids) {
      const r = MEDIA.byId.get(id);
      if (!r || r.videoUrl || r.el?.deref()?.isConnected || r.y == null) continue;
      if (r.kind === "image") continue; // images are fetched by URL
      const match = () => $$("video").find((v) => (r.poster && v.getAttribute("poster") === r.poster) || (r.src && !r.src.startsWith("blob:") && v.currentSrc === r.src));
      window.scrollTo(0, Math.max(0, r.y - innerHeight / 3));
      moved = true;
      let el = null;
      for (let i = 0; i < 25 && !(el = match()); i++) await sleep(120);
      if (el) r.el = new WeakRef(el);
    }
    return moved ? y0 : null;
  }

  function restoreScroll(y) { if (y != null) window.scrollTo(0, y); }

  // Resolve ids to what the extension needs to fetch or capture them.
  function resolveMedia(ids) {
    return ids.map((id) => {
      const r = MEDIA.byId.get(id);
      if (!r) return { id, error: "Unknown media id; call browser_read on this page first" };
      const el = r.el?.deref();
      const alive = !!(el && el.isConnected);
      return prune({ id, kind: r.kind, src: r.src, poster: r.poster, videoUrl: r.videoUrl, alt: r.alt, size: r.w && r.h ? r.w + "x" + r.h : undefined, duration: r.duration, alive, ctx: r.ctx });
    });
  }

  // Element rectangle in document coordinates (for a CDP clip screenshot).
  function mediaRect(id) {
    const el = MEDIA.byId.get(id)?.el?.deref();
    if (!el || !el.isConnected) return null;
    let r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) { el.scrollIntoView({ block: "center" }); r = el.getBoundingClientRect(); }
    let x = r.left, y = r.top, win = el.ownerDocument.defaultView;
    // Same-origin iframes (Naver blog): add the frame offset.
    while (win && win !== window && win.frameElement) { const fr = win.frameElement.getBoundingClientRect(); x += fr.left; y += fr.top; win = win.parent; }
    return { x: x + scrollX, y: y + scrollY, width: r.width, height: r.height };
  }

  function canvasShot(src, w, h, maxSide) {
    const k = Math.min(1, maxSide / Math.max(w, h));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.85); // throws SecurityError on a tainted canvas
  }

  const once = (el, ev, ms) => new Promise((res) => { const t = setTimeout(() => res(false), ms); el.addEventListener(ev, () => { clearTimeout(t); res(true); }, { once: true }); });

  // Capture frames of a video in the page. Restores the player state afterwards.
  // With seekOnly, only seeks to each time and calls back so the extension can screenshot it.
  async function videoFrames(id, { count = 6, maxSide = 640, times, at } = {}) {
    const rec = MEDIA.byId.get(id);
    let v = rec?.el?.deref();
    let temp = false;
    if ((!v || !v.isConnected || v.tagName !== "VIDEO") && rec?.videoUrl) {
      // Load the file into a detached player (CDNs that send CORS headers keep the canvas readable).
      v = document.createElement("video");
      v.crossOrigin = "anonymous";
      v.muted = true;
      v.preload = "auto";
      v.src = rec.videoUrl;
      temp = true;
      if (!(await once(v, "loadeddata", 10000))) return { error: "video file did not load" };
    }
    if (!v || (!temp && !v.isConnected) || v.tagName !== "VIDEO") return { error: "Video is no longer on the page" };
    const st = { t: v.currentTime, paused: v.paused, muted: v.muted };
    v.muted = true;
    try {
      if (v.readyState < 1) {
        v.preload = "auto";
        try { await v.play(); } catch {}
        await once(v, "loadedmetadata", 5000);
        v.pause();
      } else if (!v.paused) v.pause();
      const dur = v.duration;
      let ts = times?.length ? times : !isFinite(dur) || dur <= 0 ? [v.currentTime] : count <= 1 ? [Math.min(dur * 0.1, dur)] : Array.from({ length: count }, (_, i) => (dur * (i + 0.5)) / count);
      if (at != null) ts = [at];
      const frames = [];
      for (const t of ts) {
        if (Math.abs(v.currentTime - t) > 0.05) { v.currentTime = t; await once(v, "seeked", 5000); }
        for (let i = 0; i < 20 && v.readyState < 2; i++) await sleep(100);
        if (!v.videoWidth) { frames.push({ t, error: "no frame decoded" }); continue; }
        try { frames.push({ t, data: canvasShot(v, v.videoWidth, v.videoHeight, maxSide) }); }
        catch (e) { return { tainted: true, duration: dur, times: ts }; }
      }
      return { duration: dur, frames };
    } finally {
      if (temp) { v.removeAttribute("src"); v.load(); }
      else if (at == null) {
        try { v.currentTime = st.t; } catch {}
        if (!st.paused) v.play().catch(() => {});
        v.muted = st.muted;
      }
    }
  }

  // Seek a video for an external screenshot (used when frames can't be read from a canvas).
  async function seekVideo(id, t) {
    const v = MEDIA.byId.get(id)?.el?.deref();
    if (!v) return false;
    v.muted = true;
    if (!v.paused) v.pause();
    v.currentTime = t;
    await once(v, "seeked", 5000);
    await sleep(150);
    return true;
  }

  // Draw an image element already loaded in the page (fallback when the URL can't be fetched).
  function imageFromPage(id, maxSide = 1024) {
    const el = MEDIA.byId.get(id)?.el?.deref();
    if (!el || el.tagName !== "IMG" || !el.complete || !el.naturalWidth) return { error: "not loaded" };
    try { return { data: canvasShot(el, el.naturalWidth, el.naturalHeight, maxSide) }; }
    catch { return { error: "tainted" }; }
  }

  // Ids of the media a fresh read would show first (main content before lists).
  function collectIds(out, max = 12) {
    const ids = [];
    const walk = (v) => {
      if (ids.length >= max || !v || typeof v !== "object") return;
      if (Array.isArray(v)) { v.forEach(walk); return; }
      if (typeof v.id === "string" && /^m\d+$/.test(v.id) && v.kind) { if (!ids.includes(v.id)) ids.push(v.id); return; }
      for (const k of ["main", "media", "comments", "items", "inReplyTo"]) if (k in v) walk(v[k]);
    };
    walk(out);
    return ids;
  }

  // ==========================================================================
  // Site adapters
  // ==========================================================================

  const adapters = [];
  const adapter = (name, match, read) => adapters.push({ name, match, read });

  // ---------------------------------------------------------------- YouTube
  function ytVideoItem(el) {
    const a = pick(el, "a#video-title", "a#video-title-link", "a.yt-lockup-metadata-view-model__title", "h3 a", "a[href*='/watch']", "a[href*='/shorts/']");
    const h3 = $("h3", el);
    const title = oneLine(h3?.getAttribute("title") || h3?.innerText || a?.getAttribute("title") || a?.innerText);
    if (!title) return null;
    const lines = text(el).split("\n").map((s) => s.trim()).filter((l) => l && l !== title);
    const overlay = $("ytd-thumbnail-overlay-time-status-renderer, badge-shape, .yt-badge-shape__text", el)?.textContent || "";
    const duration = lines.find((l) => /^\d{1,2}(:\d{2}){1,2}$/.test(l)) || overlay.match(/\d{1,2}(?::\d{2}){1,2}/)?.[0];
    const views = lines.find((l) => /(조회수|views?|회$|만$|천$)/.test(l) && /\d/.test(l) && l !== duration);
    const age = lines.find((l) => DATE_RE.test(l) && l.length < 20);
    const channel = $("ytd-channel-name a, #channel-name a, a[href^='/@']", el);
    return {
      title,
      url: a?.href ? a.href.replace(/&pp=[^&]*/, "") : undefined,
      channel: oneLine(channel?.innerText) || lines.find((l) => l !== title && l !== duration && l !== views && l !== age && !/^(신규|new|live|실시간)$/i.test(l) && l.length < 40),
      duration,
      views: parseCount(views),
      age,
      description: oneLine($("#description-text, .metadata-snippet-container", el)?.innerText) || undefined,
      live: /실시간|LIVE/.test(lines.join(" ")) || undefined,
    };
  }

  function ytComment(t) {
    const body = $("#content-text", t);
    if (!body) return null;
    const link = $("#published-time-text a", t)?.href;
    return {
      id: link && new URL(link).searchParams.get("lc"),
      author: oneLine($("#author-text", t)?.innerText),
      date: oneLine($("#published-time-text", t)?.innerText),
      text: cutText(text(body), 1500),
      likes: parseCount($("#vote-count-middle", t)?.innerText) ?? 0,
      replies: parseCount($("#more-replies button, #more-replies", t)?.innerText),
      pinned: !!oneLine($("#pinned-comment-badge", t)?.innerText) || undefined,
      byCreator: !!$("#author-comment-badge ytd-author-comment-badge-renderer, ytd-author-comment-badge-renderer", t) || undefined,
      creatorHeart: !!$("#creator-heart-button #creator-heart", t) || undefined,
    };
  }

  async function ytComments(opts, cursor, deadline) {
    const holder = $("ytd-comments#comments");
    if (!holder) return undefined;
    const startY = cursor?.y;
    const res = await collect({
      getItems: () => $$("ytd-comments ytd-comment-thread-renderer"),
      keyOf: (t) => $("#published-time-text a", t)?.href || text($("#content-text", t)).slice(0, 80),
      parse: ytComment,
      limit: cursor ? opts.limit : opts.comments,
      seen: new Set(cursor?.seen || []),
      startY,
      deadline,
      before: async () => {
        if (startY == null) holder.scrollIntoView();
        for (let i = 0; i < 25 && !$("ytd-comments ytd-comment-thread-renderer"); i++) {
          if (i % 5 === 4) window.scrollBy(0, 200);
          await sleep(300);
        }
      },
    });
    return {
      total: parseCount($("ytd-comments-header-renderer #count")?.innerText),
      disabled: /사용 중지|turned off/i.test(holder.innerText) || undefined,
      items: res.items,
      cursor: res.done ? undefined : { k: "comments", y: res.endY, seen: seenList(res.seen) },
    };
  }

  adapter("youtube-watch", () => /(^|\.)youtube\.com$/.test(location.hostname) && location.pathname === "/watch", async (opts, cursor, deadline) => {
    const vid = new URLSearchParams(location.search).get("v");
    if (cursor?.k === "comments") return { pageType: "video", section: "comments", comments: await ytComments(opts, cursor, deadline) };
    const ld = jsonLd().find((x) => x["@type"] === "VideoObject" && String(x.embedUrl || x.url || "").includes(vid));
    const video = $("video.html5-main-video, video");
    const likeAria = $("like-button-view-model button, segmented-like-dislike-button-view-model button")?.getAttribute("aria-label");
    const descEl = $("ytd-watch-metadata #description-inline-expander, #description-inline-expander");
    const iso = ld?.duration?.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
    const fmt = (s) => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(x).padStart(2, "0"); };
    const durationSec = iso ? (+iso[1] || 0) * 3600 + (+iso[2] || 0) * 60 + (+iso[3] || 0) : video?.duration;
    const info = oneLine($("ytd-watch-info-text #info, #info-container")?.innerText);
    const chapters = $$("ytd-macro-markers-list-item-renderer").map((c) => ({ time: oneLine($("#time", c)?.innerText), title: oneLine($("h4", c)?.innerText) })).filter((c) => c.title);
    const out = {
      pageType: "video",
      title: oneLine($("ytd-watch-metadata h1")?.innerText) || ld?.name || document.title.replace(/ - YouTube$/, ""),
      main: {
        id: vid,
        channel: prune({
          name: oneLine($("ytd-watch-metadata ytd-channel-name a")?.innerText) || ld?.author,
          url: $("ytd-watch-metadata ytd-channel-name a")?.href,
          subscribers: oneLine($("#owner-sub-count")?.innerText) || undefined,
        }),
        published: ld?.uploadDate || info.match(/\S+\s?전|\d{4}\. ?\d{1,2}\. ?\d{1,2}\./)?.[0],
        views: parseCount(ld?.interactionCount) ?? parseCount(info.match(/조회수\s?[\d.,]+\s?[천만억]?/)?.[0] || info),
        likes: likeAria ? parseCount(likeAria.match(/[\d,.]+\s?[천만억KM]?/)?.[0]) : undefined,
        duration: durationSec ? fmt(durationSec) : undefined,
        playerAt: video && video.currentTime ? fmt(video.currentTime) + (video.paused ? " (paused)" : " (playing)") : undefined,
        live: ld?.publication?.isLiveBroadcast || undefined,
        description: clean(ld?.description) || text(descEl),
        chapters: chapters.length ? chapters : undefined,
        transcriptAvailable: !!$("ytd-video-description-transcript-section-renderer") || undefined,
        media: video ? [mediaRef(video, { ctx: vid, duration: durationSec })] : undefined,
      },
      related: $$("#related yt-lockup-view-model, #related ytd-compact-video-renderer").slice(0, 10).map(ytVideoItem).filter(Boolean),
    };
    if (opts.comments > 0) out.comments = await ytComments(opts, null, deadline);
    return out;
  });

  // Results embedded in the HTML of a fully loaded search page. Used when the tab is in the
  // background and YouTube renders only the first few cards. Ignored after in-app navigation.
  function ytSearchData() {
    const nav = performance.getEntriesByType("navigation")[0];
    if (!nav || nav.name !== location.href) return null;
    const sc = [...document.scripts].find((x) => x.textContent.includes("var ytInitialData = "));
    if (!sc) return null;
    let j;
    try { const t = sc.textContent; j = JSON.parse(t.slice(t.indexOf("= ") + 2).trim().replace(/;$/, "")); } catch { return null; }
    const runs = (o) => o?.simpleText || o?.runs?.map((r) => r.text).join("") || undefined;
    const secs = j?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const out = [];
    for (const it of secs.flatMap((x) => x.itemSectionRenderer?.contents || [])) {
      const v = it.videoRenderer, c = it.channelRenderer, p = it.playlistRenderer || it.lockupViewModel;
      if (v) {
        out.push(prune({
          kind: "video", title: runs(v.title), url: "https://www.youtube.com/watch?v=" + v.videoId,
          channel: runs(v.ownerText), duration: runs(v.lengthText),
          views: parseCount((runs(v.viewCountText) || "").replace(/조회수|views?|회/gi, "")),
          age: runs(v.publishedTimeText),
          snippet: runs(v.detailedMetadataSnippets?.[0]?.snippetText),
          badges: v.badges?.map((b) => b.metadataBadgeRenderer?.label).filter(Boolean),
        }));
      } else if (c) {
        out.push(prune({ kind: "channel", title: runs(c.title), url: c.navigationEndpoint?.browseEndpoint?.canonicalBaseUrl && "https://www.youtube.com" + c.navigationEndpoint.browseEndpoint.canonicalBaseUrl, subscribers: runs(c.videoCountText) || runs(c.subscriberCountText) }));
      } else if (it.adSlotRenderer || it.searchPyvRenderer) {
        out.push({ kind: "ad" });
      } else if (it.reelShelfRenderer || it.gridShelfViewModel) {
        out.push({ kind: "shorts", title: runs(it.reelShelfRenderer?.title) || "Shorts" });
      } else if (p?.playlistId || p?.contentId) {
        out.push(prune({ kind: "playlist", title: runs(p.title) || p.metadata?.lockupMetadataViewModel?.title?.content, url: "https://www.youtube.com/playlist?list=" + (p.playlistId || p.contentId) }));
      }
    }
    return out.filter((x) => x.title || x.kind === "ad");
  }

  adapter("youtube-search", () => /(^|\.)youtube\.com$/.test(location.hostname) && location.pathname === "/results", async (opts, cursor, deadline) => {
    const query = new URLSearchParams(location.search).get("search_query");
    const res = await collect({
      getItems: () => $$("ytd-section-list-renderer #contents > ytd-item-section-renderer #contents > *, ytd-section-list-renderer ytd-reel-shelf-renderer, ytd-section-list-renderer grid-shelf-view-model"),
      keyOf: (el) => $("a[href*='/watch'], a[href*='/shorts/'], a[href^='/@'], a[href*='list=']", el)?.getAttribute("href") || null,
      parse: (el) => {
        const tag = el.tagName.toLowerCase();
        if (/ad-slot|promoted/.test(tag) || $("ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer", el)) return { kind: "ad", title: oneLine(el.innerText).slice(0, 120) };
        if (tag.includes("channel-renderer")) {
          return prune({ kind: "channel", title: oneLine($("#channel-title, #text", el)?.innerText), url: $("a#main-link, a", el)?.href, subscribers: oneLine($("#video-count, #subscribers", el)?.innerText) });
        }
        if (tag.includes("reel-shelf") || tag.includes("grid-shelf")) {
          const shorts = $$("a[href*='/shorts/']", el).map((a) => ({ title: oneLine(a.getAttribute("title") || a.innerText).slice(0, 100), url: a.href })).filter((s) => s.title);
          const uniq = shorts.filter((s, i) => shorts.findIndex((x) => x.url === s.url) === i);
          return uniq.length ? { kind: "shorts", title: oneLine($("#title, h2", el)?.innerText) || "Shorts", items: uniq.slice(0, 8) } : null;
        }
        if (tag.includes("playlist") || tag.includes("lockup") && $("a[href*='list=']", el) && !$("a[href*='/watch?v=']:not([href*='list='])", el)) {
          return prune({ kind: "playlist", title: oneLine($("h3, #video-title", el)?.innerText), url: $("a[href*='list=']", el)?.href, channel: oneLine($("ytd-channel-name, a[href^='/@']", el)?.innerText) });
        }
        if (tag.includes("shelf")) return null;
        const v = ytVideoItem(el);
        return v && { kind: "video", ...v };
      },
      limit: cursor ? opts.limit : opts.items,
      seen: new Set(cursor?.seen || []),
      startY: cursor?.y,
      deadline,
    });
    let found = res.items;
    let done = res.done;
    if (!cursor && found.length < opts.items) {
      const data = ytSearchData();
      if (data && data.length > found.length) {
        // Keep rendered entries (they carry shorts lists), add the rest from page data.
        const have = new Set(found.map((x) => x.url));
        found = [...found, ...data.filter((x) => !have.has(x.url))].slice(0, opts.items);
        done = true;
      }
    }
    const items = found.map((it, i) => ({ rank: (cursor?.n || 0) + i + 1, ...it }));
    return {
      pageType: "search",
      section: cursor ? "items" : undefined,
      engine: "YouTube",
      query,
      filters: new URLSearchParams(location.search).get("sp") ? { sp: new URLSearchParams(location.search).get("sp") } : undefined,
      items,
      facets: cursor ? undefined : { kinds: items.reduce((m, x) => ((m[x.kind] = (m[x.kind] || 0) + 1), m), {}), channels: topCounts(items.map((x) => x.channel)) },
      cursor: done ? undefined : { k: "items", y: res.endY, seen: seenList(res.seen), n: (cursor?.n || 0) + items.length },
    };
  });

  function topCounts(values, n = 6) {
    const m = {};
    for (const v of values) if (v) m[v] = (m[v] || 0) + 1;
    const top = Object.entries(m).filter(([, c]) => c > 1).sort((a, b) => b[1] - a[1]).slice(0, n);
    return top.length ? Object.fromEntries(top) : undefined;
  }

  // ---------------------------------------------------------------- X / Twitter
  const X_STAT = [
    ["replies", /([\d,]+)\s*(?:답글|replies|reply)/i],
    ["reposts", /([\d,]+)\s*(?:재게시|reposts?|retweets?)/i],
    ["likes", /([\d,]+)\s*(?:마음에 들어요|likes?)/i],
    ["bookmarks", /([\d,]+)\s*(?:북마크|bookmarks?)/i],
    ["views", /([\d,]+)\s*(?:조회수|views?)/i],
  ];

  function xMedia(article, ctx) {
    const quote = $$('[data-testid="tweetText"]', article)[1]?.closest('[role="link"]');
    const els = $$('[data-testid="tweetPhoto"] img, [data-testid="videoComponent"] video, [data-testid="videoPlayer"] video', article)
      .filter((e, i, a) => a.indexOf(e) === i && !(e.tagName === "IMG" && VIDEO_THUMB.test(e.currentSrc || e.src)));
    const refs = els.map((e) => ({ ...mediaRef(e, { ctx }), ...(quote && quote.contains(e) ? { inQuote: true } : {}) }));
    const uniq = refs.filter((r, i) => refs.findIndex((x) => x.id === r.id) === i);
    return uniq.length ? uniq : undefined;
  }

  function xTweet(article) {
    const texts = $$('[data-testid="tweetText"]', article);
    const names = $$('[data-testid="User-Name"]', article);
    const timeLink = $("time", article)?.closest("a");
    const id = timeLink?.href.match(/status\/(\d+)/)?.[1];
    if (!id) return null;
    const who = (el) => {
      const parts = text(el).split("\n").map((s) => s.trim()).filter((s) => s && s !== "·");
      const handle = parts.find((p) => p.startsWith("@"));
      return prune({ name: parts[0] !== handle ? parts[0] : undefined, handle });
    };
    const group = $('[role="group"]', article)?.getAttribute("aria-label") || "";
    const stats = {};
    for (const [k, re] of X_STAT) { const m = group.match(re); if (m) stats[k] = parseCount(m[1]); }
    const quoteBox = texts[1] && texts[1].closest('[role="link"]');
    const social = oneLine($('[data-testid="socialContext"]', article)?.innerText);
    const translated = $$("span", article).some((s) => s.childElementCount === 0 && /^(원문 언어|Translated from)/.test(s.textContent.trim()));
    const cardLink = $('[data-testid="card.wrapper"] a', article)?.href;
    return prune({
      id,
      url: timeLink.href,
      author: names[0] ? who(names[0]) : undefined,
      time: $("time", article)?.getAttribute("datetime"),
      text: texts[0] && !(quoteBox && quoteBox.contains(texts[0])) ? text(texts[0]) : undefined,
      lang: texts[0]?.getAttribute("lang") || undefined,
      translated: translated || undefined,
      truncated: !!$('[data-testid="tweet-text-show-more-link"]', article) || undefined,
      context: social || undefined,
      ad: /^(광고|Ad|Promoted)$/i.test(oneLine($('[data-testid="placementTracking"] span, div[dir] > span', article)?.innerText)) || undefined,
      media: xMedia(article, timeLink.href),
      link: cardLink,
      quote: quoteBox ? prune({ author: names[1] ? who(names[1]) : undefined, text: text(texts[1]) }) : undefined,
      stats,
    });
  }

  const xArticles = () => $$('[data-testid="primaryColumn"] article[data-testid="tweet"]');

  adapter("x-status", () => /(^|\.)(x|twitter)\.com$/.test(location.hostname) && /\/status\/\d+/.test(location.pathname), async (opts, cursor, deadline) => {
    const statusId = location.pathname.match(/status\/(\d+)/)[1];
    const seen = new Set(cursor?.seen || []);
    let main, context = [];
    if (!cursor) {
      for (let i = 0; i < 20 && !xArticles().length; i++) await sleep(300);
      for (const a of xArticles()) {
        const t = xTweet(a);
        if (!t) continue;
        if (t.id === statusId) { main = t; seen.add(t.id); break; }
        context.push(t);
        seen.add(t.id);
      }
    }
    const res = await collect({
      getItems: xArticles,
      keyOf: (a) => $("time", a)?.closest("a")?.href.match(/status\/(\d+)/)?.[1],
      parse: xTweet,
      limit: cursor ? opts.limit : opts.comments,
      seen,
      startY: cursor?.y,
      deadline,
    });
    const replies = { items: res.items, cursor: res.done ? undefined : { k: "comments", y: res.endY, seen: seenList(res.seen) } };
    if (cursor) return { pageType: "post", section: "comments", comments: replies };
    return {
      pageType: "post",
      title: main ? `${main.author?.name || ""} ${main.author?.handle || ""}`.trim() : document.title,
      main: main || undefined,
      inReplyTo: context.length ? context : undefined,
      comments: opts.comments > 0 ? replies : undefined,
    };
  });

  adapter("x-feed", () => /(^|\.)(x|twitter)\.com$/.test(location.hostname) && !!$('[data-testid="primaryColumn"]'), async (opts, cursor, deadline) => {
    for (let i = 0; i < 20 && !xArticles().length; i++) await sleep(300);
    const res = await collect({
      getItems: xArticles,
      keyOf: (a) => $("time", a)?.closest("a")?.href.match(/status\/(\d+)/)?.[1],
      parse: xTweet,
      limit: cursor ? opts.limit : opts.items,
      seen: new Set(cursor?.seen || []),
      startY: cursor?.y,
      deadline,
    });
    const tab = oneLine($('[data-testid="primaryColumn"] [role="tab"][aria-selected="true"]')?.innerText);
    const q = new URLSearchParams(location.search).get("q");
    return {
      pageType: q ? "search" : "feed",
      section: cursor ? "items" : undefined,
      title: q ? `X search: ${q}` : oneLine($('[data-testid="primaryColumn"] h2')?.innerText) || document.title.replace(/^\(\d+\)\s*/, ""),
      query: q || undefined,
      tab: tab || undefined,
      items: res.items,
      facets: cursor ? undefined : { authors: topCounts(res.items.map((t) => t.author?.handle)) },
      cursor: res.done ? undefined : { k: "items", y: res.endY, seen: seenList(res.seen) },
    };
  });


  // ---------------------------------------------------------------- Instagram
  // Post and profile data are embedded as JSON in the HTML; it lists every carousel slide
  // (the DOM only holds the few around the current one) with full-size image and video URLs.
  function igFind(test, max = 1) {
    const found = [];
    const walk = (v, d) => {
      if (found.length >= max || !v || typeof v !== "object" || d > 45) return;
      if (test(v)) { found.push(v); return; }
      for (const k in v) walk(v[k], d + 1);
    };
    for (const sc of document.querySelectorAll("script[type='application/json']")) {
      if (found.length >= max) break;
      try { walk(JSON.parse(sc.textContent), 0); } catch {}
    }
    return found;
  }

  function igMediaRefs(m, ctx) {
    const one = (x) => {
      const img = x.image_versions2?.candidates?.[0];
      const vid = x.video_versions?.[0];
      return dataMediaRef({
        kind: vid ? "video" : "image",
        src: img?.url, videoUrl: vid?.url,
        alt: x.accessibility_caption,
        w: vid?.width || img?.width || x.original_width, h: vid?.height || img?.height || x.original_height,
        duration: x.video_duration, ctx,
      });
    };
    return (m.carousel_media?.length ? m.carousel_media : [m]).map(one).filter(Boolean);
  }

  const igDate = (t) => (t ? new Date(t * 1000).toISOString() : undefined);

  adapter("instagram-post", () => /(^|\.)instagram\.com$/.test(location.hostname) && /\/(p|reel|reels|tv)\/[\w-]+/.test(location.pathname), async (opts) => {
    const code = location.pathname.match(/\/(?:p|reel|reels|tv)\/([\w-]+)/)[1];
    const [m] = igFind((v) => v.code === code && (v.image_versions2 || v.carousel_media));
    if (!m) {
      // Opened by in-app navigation: no embedded data. Fall back to what is rendered.
      const box = $("main");
      return { pageType: "post", main: { text: box ? readableText(box) : "", media: mediaIn(box) }, warnings: undefined };
    }
    const comments = igFind((v) => typeof v.text === "string" && "comment_like_count" in v && v.user, 200)
      .filter((c, i, a) => a.findIndex((x) => x.pk === c.pk) === i)
      .map((c) => prune({
        author: c.user?.username,
        date: igDate(c.created_at),
        text: cutText(clean(c.text), 1500),
        likes: c.comment_like_count,
        replies: c.child_comment_count || undefined,
        pinned: c.is_pinned || undefined,
        byAuthor: c.user?.username === m.user?.username || undefined,
      }));
    const caption = clean(m.caption?.text || "");
    return {
      pageType: m.media_type === 2 || m.product_type === "clips" ? "video" : "post",
      title: oneLine(caption.split("\n")[0]).slice(0, 120) || undefined,
      main: {
        author: prune({ username: m.user?.username, name: m.user?.full_name || undefined, url: m.user?.username ? "https://www.instagram.com/" + m.user.username + "/" : undefined, verified: m.user?.is_verified || undefined }),
        coauthors: m.coauthor_producers?.map((u) => u.username).filter(Boolean),
        date: igDate(m.taken_at),
        location: m.location?.name,
        text: caption,
        likes: m.like_count,
        comments: m.comment_count,
        views: m.play_count || m.view_count || undefined,
        slides: m.carousel_media_count || undefined,
        music: m.clips_metadata?.music_info?.music_asset_info ? oneLine(m.clips_metadata.music_info.music_asset_info.display_artist + " - " + m.clips_metadata.music_info.music_asset_info.title) : undefined,
        media: igMediaRefs(m, location.href),
      },
      comments: opts.comments > 0 && comments.length ? { total: m.comment_count, items: comments.slice(0, opts.comments) } : undefined,
    };
  });

  adapter("instagram-profile", () => /(^|\.)instagram\.com$/.test(location.hostname) && /^\/[\w.]+\/?(reels\/|tagged\/)?$/.test(location.pathname) && !!$("header"), async (opts, cursor, deadline) => {
    const name = location.pathname.split("/")[1];
    const desc = meta("description") || "";
    const header = $("header");
    const posts = await collect({
      getItems: () => $$("main a[href*='/p/'], main a[href*='/reel/']").filter((a) => $("img", a)),
      keyOf: (a) => a.getAttribute("href"),
      parse: (a) => {
        const img = $("img", a);
        const kind = /\/reel\//.test(a.getAttribute("href")) ? "reel" : "post";
        const { alt, ...thumb } = mediaRef(img, { ctx: a.href }); // alt repeats the caption
        return prune({ kind, url: a.href, caption: oneLine(img.getAttribute("alt") || "").slice(0, 200) || undefined, media: [thumb] });
      },
      limit: cursor ? opts.limit : Math.min(opts.items, 24),
      seen: new Set(cursor?.seen || []),
      startY: cursor?.y,
      deadline,
    });
    return {
      pageType: "profile",
      title: "@" + name,
      main: cursor ? undefined : prune({
        username: name,
        name: [oneLine($("header h1, header h2, header span[dir=auto]")?.innerText)].find((n) => n && n !== name),
        followers: desc.match(/(?:팔로워|Followers)\s*([\d.,]+[KMB만억]?)/i)?.[1] || desc.match(/([\d.,]+[KMB만억]?)\s*(?:Followers|팔로워)/i)?.[1],
        posts: desc.match(/(?:게시물|Posts)\s*([\d.,]+)/i)?.[1] || desc.match(/([\d.,]+)\s*(?:Posts|게시물)/i)?.[1],
        bio: header ? cutText(readableText(header).split("\n").map((l) => l.trim())
          .filter((l) => l && l !== name && !/^\[image/.test(l) && !/^(게시물|팔로워|팔로우|Posts|Followers|Following|메시지 보내기|Message|Follow|Edit profile|프로필 편집)(\s|$)/i.test(l))
          .join("\n"), 800) || undefined : undefined,
      }),
      section: cursor ? "items" : undefined,
      items: posts.items,
      cursor: posts.done ? undefined : { k: "items", y: posts.endY, seen: seenList(posts.seen) },
    };
  });


  // ---------------------------------------------------------------- DC Inside
  // Galleries: /board/, /mgallery/board/ (minor), /mini/board/; view = post, lists = board.
  const isDc = () => location.hostname === "gall.dcinside.com";

  // Writer cell: nickname plus fixed id or partial IP ("ㅇㅇ(118.235)").
  function dcWriter(el) {
    if (!el) return undefined;
    const nick = el.getAttribute("data-nick") || oneLine($(".nickname", el)?.innerText);
    const uid = el.getAttribute("data-uid");
    const ip = el.getAttribute("data-ip");
    return prune({ name: nick || undefined, id: uid || undefined, ip: ip ? ip : undefined });
  }

  function dcGallery() {
    return oneLine($(".page_head h2, .page_head .fl h2")?.innerText).replace(/\s*ⓘ.*$/, "") || document.title.split(" - ")[1]?.trim();
  }

  adapter("dcinside-post", () => isDc() && /\/board\/view\//.test(location.pathname), async (opts) => {
    const head = $(".gallview_head");
    const no = new URLSearchParams(location.search).get("no");
    const body = $(".write_div");
    const writer = dcWriter($(".gall_writer", head));
    const num = (sel) => parseCount(($(sel, head)?.innerText || "").replace(/[^\d.,]/g, ""));
    // Comments are rendered into .comment_box; replies sit in a nested reply list.
    const items = $$(".comment_box li.ub-content").map((li) => {
      if (li.classList.contains("dory") || $(".dory", li)) return null; // ad slot
      const txt = $(".usertxt", li);
      const con = $("img.written_dccon, .coment_dccon img", li);
      const t = txt ? clean(txt.innerText).replace(/\s*-\s*dc (official )?App$/i, "") : con ? "[디시콘" + (con.getAttribute("alt") ? ": " + con.getAttribute("alt") : "") + "]" : oneLine($(".del_reply, .cmt_txtbox", li)?.innerText);
      if (!t) return null;
      const w = dcWriter($(".gall_writer", li));
      return prune({
        author: w?.name, authorId: w?.id, ip: w?.ip,
        date: oneLine($(".date_time", li)?.innerText) || undefined,
        text: cutText(t, 1500),
        reply: !!li.closest(".reply_list, .reply_box") || undefined,
        byAuthor: (w && writer && ((w.id && w.id === writer.id) || (!w.id && w.name === writer.name && w.ip === writer.ip))) || undefined,
      });
    }).filter(Boolean);
    const text = body ? readableText(body).replace(/\n?-\s*dc (official )?App\s*$/i, "").trim() : "";
    return {
      pageType: "post",
      title: oneLine($(".title_subject", head)?.innerText) || document.title.split(" - ")[0],
      main: {
        gallery: dcGallery(),
        category: oneLine($(".title_headtext", head)?.innerText).replace(/^\[|\]$/g, "") || undefined,
        author: writer,
        date: $(".gall_date", head)?.getAttribute("title") || oneLine($(".gall_date", head)?.innerText),
        views: num(".gall_count"),
        recommends: parseCount($("#recommend_view_up_" + no)?.innerText),
        downvotes: parseCount($("#recommend_view_down_" + no)?.innerText),
        comments: num(".gall_comment"),
        text,
        media: body ? mediaIn(body) : undefined,
      },
      comments: opts.comments > 0 && items.length ? { total: num(".gall_comment"), items: items.slice(0, opts.comments) } : undefined,
    };
  });

  adapter("dcinside-list", () => isDc() && /\/board\/lists\//.test(location.pathname), async (opts) => {
    const p = new URLSearchParams(location.search);
    const rows = $$(".gall_list tbody tr.ub-content").filter((r) => r.getAttribute("data-no"));
    const items = rows.map((r) => {
      const a = $(".gall_tit a:not(.reply_numbox)", r);
      if (!a) return null;
      const icon = $(".gall_tit em.icon_img", r)?.className || "";
      const reply = oneLine($(".reply_num", r)?.innerText).match(/\d+/g) || [];
      const w = dcWriter($(".gall_writer", r));
      const type = r.getAttribute("data-type") || "";
      return prune({
        no: +r.getAttribute("data-no"),
        subject: oneLine($(".gall_subject", r)?.innerText) || undefined,
        title: oneLine(a.innerText),
        url: a.href,
        comments: reply[0] ? +reply[0] : undefined,
        author: w?.name, authorId: w?.id, ip: w?.ip,
        date: $(".gall_date", r)?.getAttribute("title") || oneLine($(".gall_date", r)?.innerText),
        views: parseCount($(".gall_count", r)?.innerText),
        recommends: parseCount($(".gall_recommend", r)?.innerText),
        notice: /notice/.test(type + icon) || undefined,
        recommended: /recom/.test(type + icon) || undefined,
        hasImage: /pic|img/.test(type + icon) || undefined,
        hasVideo: /movie|video/.test(type + icon) || undefined,
      });
    }).filter(Boolean);
    const regular = items.filter((x) => !x.notice);
    const page = +p.get("page") || 1;
    const nextA = $$(".bottom_paging_box a").find((a) => +oneLine(a.innerText) === page + 1) || $(".bottom_paging_box a.search_next, .bottom_paging_box a.page_next");
    const counts = (key) => topCounts(regular.map((x) => x[key]));
    return {
      pageType: "list",
      title: dcGallery(),
      board: prune({
        gallery: dcGallery(),
        id: p.get("id"),
        mode: p.get("exception_mode") === "recommend" ? "개념글" : p.get("exception_mode") === "notice" ? "공지" : "전체글",
        subject: oneLine($(".list_array_option .on, .center_box .on")?.innerText) && p.get("search_head") ? oneLine($(".center_box li.on, .center_box a.on")?.innerText) : undefined,
        search: p.get("s_keyword") || p.get("search_keyword") ? { keyword: p.get("s_keyword") || p.get("search_keyword"), field: p.get("s_type") || p.get("search_type") || undefined } : undefined,
        page,
      }),
      items: items.slice(0, Math.max(opts.items, items.filter((x) => x.notice).length + 1)),
      facets: prune({ subjects: counts("subject"), authors: counts("author"), dateRange: (() => { const d = regular.map((x) => x.date).filter((x) => /^\d{4}-/.test(x || "")).sort(); return d.length ? [d[0].slice(0, 10), d[d.length - 1].slice(0, 10)] : undefined; })() }),
      next: nextA ? { url: nextA.href } : undefined,
    };
  });

  // ---------------------------------------------------------------- GitHub
  // Sidebar sections are found by their visible h2 ("About", "Languages"); GitHub renders a hidden narrow-layout copy too.
  function ghSection(heading) {
    const h = $$("h2").find((e) => visible(e) && oneLine(e.innerText) === heading);
    return h?.parentElement;
  }

  adapter("github-repo", () => location.hostname === "github.com" && /^\/[^/]+\/[^/]+\/?$/.test(location.pathname) && !!$('[data-testid="repo-name-wrapper"], #repository-container-header, [data-testid="directory-content"], table[aria-labelledby="folders-and-files"]'), async () => {
    const about = ghSection("About");
    const langs = ghSection("Languages");
    const count = (sel) => parseCount(oneLine($(sel)?.innerText).match(/\d[\d.,]*\s?[kKmM]?/)?.[0]);
    const rows = $$('table[aria-labelledby="folders-and-files"] tbody tr, [data-testid="directory-content"] tr')
      .map((r) => {
        const a = $("a[aria-label]", r) || $("a", r);
        const label = a?.getAttribute("aria-label") || "";
        const name = oneLine(a?.innerText);
        if (!name) return null;
        const cells = $$("td", r).map((c) => oneLine(c.innerText)).filter(Boolean);
        return prune({ name, type: /Directory/i.test(label) ? "dir" : /File/i.test(label) ? "file" : undefined, lastCommit: cells.find((c) => c !== name && !DATE_RE.test(c)), date: $("relative-time", r)?.getAttribute("datetime") });
      })
      .filter(Boolean);
    const uniq = rows.filter((r, i) => rows.findIndex((x) => x.name === r.name) === i);
    const aboutText = about ? readableText(about) : "";
    const readme = $("article.markdown-body");
    const nwo = location.pathname.replace(/^\/|\/$/g, "");
    const titleDesc = document.title.startsWith(nwo + ": ") ? document.title.slice(nwo.length + 2).replace(/ · GitHub$/, "") : undefined;
    return {
      pageType: "repo",
      title: nwo,
      main: {
        description: aboutText.replace(/^About\s*/, "").split("\n").find((l) => l.length > 10 && !/^(Readme|Activity|License|Stars?|Watch|Forks?|Custom properties|Report repository)/i.test(l)) || titleDesc || meta("og:description"),
        homepage: $("a[href^='http']:not([href*='github.com'])", about || document.createElement("div"))?.href,
        topics: $$("a.topic-tag, a[href*='/topics/']", about || document).map((a) => oneLine(a.innerText)).filter(Boolean),
        stars: count('[data-testid="star-button"], #repo-stars-counter-star'),
        forks: count('[data-testid="fork-button"], #repo-network-counter'),
        license: (aboutText || oneLine($$("a[href*='LICENSE'], a[href*='#license']").map((a) => a.innerText).join(" "))).match(/(MIT|Apache-2\.0|[AL]?GPL-[\d.]+|BSD[\w.-]*|MPL-2\.0|ISC|Unlicense|[\w.-]+(?= license))/i)?.[0],
        languages: langs ? $$("li", langs).map((li) => oneLine(li.innerText)).filter(Boolean) : undefined,
        commits: parseCount(oneLine($('a[href*="/commits/"]')?.innerText)),
        latestCommit: oneLine($('[data-testid="latest-commit"]')?.innerText) || undefined,
        openIssues: parseCount($('#issues-tab [class*="Counter"], #issues-repo-tab-count')?.innerText),
        openPRs: parseCount($('#pull-requests-tab [class*="Counter"], #pull-requests-repo-tab-count')?.innerText),
      },
      files: uniq.length ? uniq : undefined,
      readme: readme ? readableText(readme) : undefined,
    };
  });

  // ---------------------------------------------------------------- Google
  adapter("google-search", () => /(^|\.)google\.[a-z.]+$/.test(location.hostname) && location.pathname === "/search", async (opts) => {
    const params = new URLSearchParams(location.search);
    const query = $("textarea[name=q], input[name=q]")?.value || params.get("q");
    const items = [];
    for (const h of $$("#rso a h3, #search a h3")) {
      const a = h.closest("a");
      if (!a || !/^https?:/.test(a.href) || /google\.[a-z.]+\/(search|url)/.test(a.href)) continue;
      let block = a;
      for (let i = 0; i < 10 && block.parentElement && block.parentElement.id !== "rso"; i++) {
        block = block.parentElement;
        if (block.querySelector("cite") && (block.innerText || "").length > (a.innerText || "").length + 40) break;
      }
      const parent = items.find((it) => it._block.contains(block) || it._block.contains(a));
      const title = oneLine(h.innerText);
      if (parent) { (parent.sitelinks ||= []).push({ title, url: a.href }); continue; }
      const leaves = $$("div, span", block).filter((n) => !n.closest("a") && n.children.length <= 2).map((n) => oneLine(n.innerText)).filter((t) => t.length > 40);
      const snippet = leaves.sort((x, y) => y.length - x.length)[0];
      const date = snippet?.match(/^(\d{4}\.\s?\d{1,2}\.\s?\d{1,2}\.|[A-Z][a-z]{2} \d{1,2}, \d{4}|\d+\s?\S+\s?전)\s?—\s?/);
      items.push({
        _block: block,
        rank: items.length + 1,
        title,
        url: a.href,
        source: oneLine($("span", a.parentElement?.querySelector("cite")?.closest("div")?.parentElement || a)?.innerText) || undefined,
        site: host(a.href),
        date: date ? date[1] : undefined,
        snippet: date ? snippet.slice(date[0].length) : snippet,
      });
    }
    for (const it of items) { delete it._block; if (it.source === it.title || it.source?.startsWith("http")) delete it.source; }
    const paa = $$("[jsname='Cpkphb'] [role='button'], .related-question-pair, div[data-q]").map((e) => e.getAttribute("data-q") || oneLine(e.innerText)).filter(Boolean);
    const related = $$("#bres a, #botstuff a").map((a) => oneLine(a.innerText)).filter((t) => t && !/^\d+$|^(다음|Next|이전|Previous)$/.test(t));
    const ads = $$("#tads [data-text-ad], #tads .uEierd, #tadsb [data-text-ad]").map((e) => ({ title: oneLine($("[role='heading'], h3", e)?.innerText), url: $("a", e)?.href })).filter((a) => a.title);
    const tbs = params.get("tbs");
    const vertical = oneLine($("[role=navigation] [aria-current='page'], [role=listitem] [aria-current='page'], [selected]")?.innerText);
    return {
      pageType: "search",
      engine: "Google",
      query,
      filters: prune({ tab: vertical || params.get("tbm") || params.get("udm"), tbs, page: params.get("start") ? Math.floor(+params.get("start") / 10) + 1 : 1 }),
      resultCount: oneLine($("#result-stats")?.innerText) || undefined,
      items: items.slice(0, opts.items),
      ads: ads.length ? ads : undefined,
      peopleAlsoAsk: paa.length ? [...new Set(paa)].slice(0, 8) : undefined,
      relatedSearches: related.length ? [...new Set(related)].slice(0, 10) : undefined,
      facets: facets(items),
      next: $("#pnnext")?.href ? { url: $("#pnnext").href } : undefined,
    };
  });

  // ---------------------------------------------------------------- Naver
  const NAVER_TABS = { "tab.blog.all": "블로그", "tab.cafe.all": "카페", "tab.news.all": "뉴스", "tab.image.all": "이미지", "tab.view.all": "VIEW", "tab.kin.all": "지식iN", "tab.web.all": "웹문서", "tab.video.all": "동영상", "tab.shopping.all": "쇼핑" };

  adapter("naver-search", () => location.hostname === "search.naver.com", async (opts) => {
    const params = new URLSearchParams(location.search);
    const query = $("input[name=query]")?.value || params.get("query");
    const nso = params.get("nso") || "";
    const range = nso.match(/p:from(\d{8})to(\d{8})/);
    const fmt = (d) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`;
    const scope = $("#main_pack") || document.body;
    const lists = findLists(scope);
    const sections = lists.map((l) => ({ label: listLabel(l.parent), items: l.members.map(parseGenericItem).filter(Boolean) })).filter((s) => s.items.length >= 3);
    const [first, ...rest] = sections;
    const items = (first?.items || []).map((it, i) => ({ rank: i + 1, ...it }));
    return {
      pageType: "search",
      engine: "Naver",
      query,
      filters: prune({
        tab: NAVER_TABS[params.get("ssc")] || params.get("where") || params.get("ssc"),
        sort: params.get("sm") === "tab_opt" || /so:dd/.test(nso) ? (/so:dd/.test(nso) ? "최신순" : "관련도순") : undefined,
        dateRange: range ? [fmt(range[1]), fmt(range[2])] : /p:1d|p:1w|p:1m|p:3m|p:6m|p:1y/.exec(nso)?.[0]?.slice(2),
      }),
      items: items.slice(0, opts.items),
      sections: rest.length ? rest.slice(0, 3).map((s) => ({ ...s, items: s.items.slice(0, 5) })) : undefined,
      facets: facets(items),
    };
  });

  // Naver blog posts render inside a same-origin iframe (#mainFrame).
  adapter("naver-blog-post", () => /(^|\.)blog\.naver\.com$/.test(location.hostname) && !!(document.querySelector("iframe#mainFrame")?.contentDocument || $(".se-main-container, #postViewArea")), async (opts, cursor, deadline) => {
    const doc = document.querySelector("iframe#mainFrame")?.contentDocument || document;
    const q = (s) => pick(doc, ...s.split(/,\s*/));
    const body = q(".se-main-container, #postViewArea, .post-view");
    const out = {
      pageType: "post",
      title: oneLine(q(".se-title-text, .se_title, .htitle .pcol1, .pcol1, .htitle")?.innerText) || document.title.replace(/ : 네이버 블로그$/, ""),
      main: {
        author: oneLine(q(".nick, .se_author, .writer")?.innerText) || undefined,
        blog: oneLine(doc.querySelector("#blog-title, .blog_title, #nickNameArea")?.innerText) || undefined,
        date: oneLine(q(".se_publishDate, .date, .se_date")?.innerText) || undefined,
        category: oneLine(q(".blog2_series a, .cate, .category")?.innerText) || undefined,
        text: body ? readableText(body) : "",
        media: body ? mediaIn(body) : undefined,
        likes: parseCount(q(".u_likeit_text._count, .u_cnt._count, ._sympathyCount")?.innerText),
        commentCount: parseCount(q("#commentCount, ._commentCount, .btn_comment")?.innerText),
      },
    };
    if (opts.comments > 0 && out.main.commentCount) {
      const box = () => [...doc.querySelectorAll(".u_cbox_comment")];
      const toggle = !box().length && q(".btn_comment, ._cmtList, a[class*='comment']");
      if (toggle) {
        toggle.click();
        for (let i = 0; i < 20 && !box().length && Date.now() < deadline; i++) await sleep(300);
      }
      const items = box().slice(0, opts.comments).map((c) => prune({
        author: oneLine(c.querySelector(".u_cbox_nick")?.innerText),
        date: oneLine(c.querySelector(".u_cbox_date")?.innerText),
        text: text(c.querySelector(".u_cbox_contents")),
        likes: parseCount(c.querySelector(".u_cbox_cnt_recomm")?.innerText),
        reply: c.classList.contains("u_cbox_type_reply") || undefined,
      })).filter((c) => c.text);
      out.comments = { total: out.main.commentCount, items };
      if (toggle) toggle.click(); // close the comment panel we opened
    }
    return out;
  });

  // ---------------------------------------------------------------- Ruliweb
  adapter("ruliweb-post", () => /(^|\.)ruliweb\.com$/.test(location.hostname) && /\/read\/\d+/.test(location.pathname), async (opts) => {
    const info = oneLine($(".user_info")?.innerText);
    const body = $(".view_content");
    const rows = $$(".comment_view.normal tr.comment_element, .comment_view:not(.best) tr.comment_element");
    const comments = rows.map((r) => {
      const t = text(pick(r, ".text_wrapper .text", ".text"));
      if (!t) return null;
      const nick = $(".nick", r);
      const name = nick && [...nick.querySelectorAll("span, a")].map((e) => e.className ? "" : oneLine(e.textContent)).find(Boolean);
      return prune({
        author: name || oneLine(nick?.innerText).replace(/^작성자\s*/, "").replace(/\s*\(\d+\)$/, ""),
        date: oneLine($(".time", r)?.innerText),
        text: cutText(t, 1500),
        likes: parseCount(pick(r, ".btn_like .num", ".btn_like", ".num")?.innerText),
        best: !!$(".icon_best", r) || undefined,
        reply: r.classList.contains("child") || undefined,
        replyTo: oneLine($(".p_nick", r)?.innerText) || undefined,
        byAuthor: !!$(".icon_writer", r) || undefined,
      });
    }).filter(Boolean);
    return {
      pageType: "post",
      title: oneLine($(".subject_text")?.innerText) || document.title,
      main: {
        board: oneLine($(".board_name, .board_main_top h1, .tit_board")?.innerText) || document.title.split(" - ")[1],
        category: oneLine($(".category_text")?.innerText) || undefined,
        author: oneLine($(".user_view .nick")?.innerText) || undefined,
        date: oneLine($(".regdate")?.innerText).replace(/[()]/g, "") || undefined,
        views: parseCount(info.match(/조회\s*([\d,]+)/)?.[1]),
        recommends: parseCount(info.match(/추천\s*([\d,]+)/)?.[1]),
        text: body ? readableText(body) : "",
        media: body ? mediaIn(body) : undefined,
      },
      comments: { total: parseCount($(".comment_count, .num_reply")?.innerText) ?? comments.length, items: comments.slice(0, opts.comments) },
    };
  });

  // ==========================================================================
  // Output budget
  // ==========================================================================

  const size = (o) => JSON.stringify(o).length;

  // Shrink the result until it fits maxChars: long fields first, then list tails, then main text.
  function fit(out, maxChars) {
    if (size(out) <= maxChars) return out;
    out.truncated = true;
    const lists = [["related"], ["comments", "items"], ["items"], ["sections"], ["files"], ["inReplyTo"]];
    const get = (path) => path.reduce((o, k) => o?.[k], out);
    for (const cap of [600, 300, 160]) {
      for (const path of lists) {
        const arr = get(path);
        if (!Array.isArray(arr)) continue;
        for (const it of arr) {
          for (const k of ["text", "snippet", "description"]) if (typeof it[k] === "string") it[k] = cutText(it[k], cap);
          if (Array.isArray(it.items)) for (const sub of it.items) for (const k of ["text", "snippet"]) if (typeof sub[k] === "string") sub[k] = cutText(sub[k], cap);
        }
      }
      if (size(out) <= maxChars) return out;
    }
    if (typeof out.readme === "string") out.readme = cutText(out.readme, Math.max(1500, maxChars - size({ ...out, readme: "" }) - 200));
    if (out.main?.description) out.main.description = cutText(out.main.description, 1200);
    // Drop list tails, least important first.
    for (const path of [["related"], ["files"], ["sections"], ["comments", "items"], ["items"], ["inReplyTo"]]) {
      const arr = get(path);
      if (path[0] === "sections" && Array.isArray(arr)) {
        for (let n = 12; n >= 3 && size(out) > maxChars; n -= 3) for (const s of arr) if (s.items?.length > n) s.items.length = n;
      }
      while (Array.isArray(arr) && arr.length > 3 && size(out) > maxChars) arr.pop();
    }
    if (out.main?.text && size(out) > maxChars) {
      const room = Math.max(800, maxChars - size({ ...out, main: { ...out.main, text: "" } }) - 50);
      out.main.text = cutText(out.main.text, room);
    }
    if (out.readme && size(out) > maxChars) out.readme = cutText(out.readme, Math.max(800, maxChars - size({ ...out, readme: "" }) - 50));
    return out;
  }

  // ==========================================================================
  // Entry point
  // ==========================================================================

  async function run(options = {}) {
    const opts = {
      maxChars: Math.max(2000, options.maxChars ?? 12000),
      comments: Math.max(0, options.comments ?? 20),
      items: Math.max(1, options.items ?? 30),
      limit: Math.max(1, options.limit ?? options.comments ?? 20),
      maxMs: Math.min(25000, options.maxMs ?? 15000),
    };
    const deadline = Date.now() + opts.maxMs;
    const cursor = options.cursor ? decodeCursor(options.cursor) : null;
    if (options.cursor && !cursor) throw new Error("Invalid cursor");
    const startY = window.scrollY;
    const warnings = [];
    let out, used = "generic";
    try {
      const ad = adapters.find((a) => { try { return a.match(); } catch { return false; } });
      if (ad) {
        used = ad.name;
        try {
          if (cursor?.k === "offset") {
            // Comments already in the page: re-read and skip the ones returned before.
            const full = await ad.read({ ...opts, comments: cursor.o + opts.limit }, null, deadline);
            const all = full?.comments?.items || [];
            out = { pageType: full?.pageType, section: "comments", comments: { total: full?.comments?.total, items: all.slice(cursor.o) } };
            if (all.length === cursor.o + opts.limit && (full.comments.total ?? Infinity) > all.length) out.comments.cursor = { k: "offset", o: all.length };
          } else {
            out = await ad.read(opts, cursor, deadline);
            const c = out?.comments;
            if (!cursor && c?.items?.length && !c.cursor && c.items.length >= opts.comments && (c.total ?? 0) > c.items.length) c.cursor = { k: "offset", o: c.items.length };
          }
        } catch (e) {
          warnings.push(`${ad.name} adapter failed (${e.message}); used generic extraction`);
          out = null;
        }
        if (out && !cursor && !out.main?.text && !out.main?.description && !out.items?.length && !out.sections?.length && !out.main?.id && !out.files) {
          warnings.push(`${ad.name} adapter found nothing; used generic extraction`);
          out = null;
        }
      }
      if (!out) {
        if (cursor) throw new Error("This cursor can't be continued on this page; read it again without a cursor");
        used = "generic";
        out = genericRead(opts);
      }
    } finally {
      if (!options.keepScroll && Math.abs(window.scrollY - startY) > 2) window.scrollTo(0, startY);
    }
    if (used === "generic" && (out.main?.text || "").length < 200 && !out.items?.length && !out.sections?.length && $$("iframe").some((f) => f.offsetWidth * f.offsetHeight > innerWidth * innerHeight * 0.3)) {
      warnings.push("Most of this page is inside an iframe that couldn't be read");
    }
    if (document.visibilityState === "hidden" && (out.cursor || out.comments?.cursor || /youtube|x\.com|twitter/.test(used))) {
      warnings.push("Tab is in the background, so lazily loaded comments or items may be missing");
    }
    const cursorOut = out.cursor || out.comments?.cursor;
    if (out.comments?.cursor) out.comments.cursor = encodeCursor(out.comments.cursor);
    if (out.cursor) out.cursor = encodeCursor(out.cursor);
    const result = prune({
      url: location.href,
      site: location.hostname.replace(/^www\./, ""),
      reader: used,
      ...out,
      warnings: warnings.length ? warnings : undefined,
    });
    fit(result, opts.maxChars);
    if (cursorOut && result.truncated) result.hint = "Pass cursor to browser_read to continue.";
    return result;
  }

  globalThis.__tandemReader = { version: VERSION, run, resolveMedia, reviveMedia, restoreScroll, mediaRect, videoFrames, seekVideo, imageFromPage, collectIds };
})();
