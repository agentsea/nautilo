import assert from "node:assert/strict";
import { chromium } from "playwright";
import type { HtmlComments, HtmlCommentMutation } from "@nautilo/types";

const roomId = "00000000-0000-4000-8000-000000000002";
const genies = ["Nova", "Lyra"].map(name => ({ actorId: crypto.randomUUID(), agentId: crypto.randomUUID(), name, handle: name.toLowerCase() }));
const review: HtmlComments = { roomId, genies, roomLabel: "Editorial", viewer: crypto.randomUUID(), version: null, threads: [] };
const source = "<p>Read the <em>morning</em> paper before breakfast.</p><p>Second paragraph.</p>";
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage();
  page.on("pageerror", e => console.error(e.message));
  page.setDefaultTimeout(8000);
  let token = "";
  let reject = false;
  let unavailable = false;
  await page.route("**/api/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith("/html-comments")) {
      assert.equal(url.searchParams.get("roomId"), roomId);
      if (request.method() === "POST") {
        const { action, version } = request.postDataJSON() as HtmlCommentMutation;
        if (reject) { reject = false; return route.fulfill({ status: 409, json: { error: "Changed" } }); }
        assert.equal(version, review.version);
        review.version = crypto.randomUUID();
        const recipient = (address = "me") => address === "me"
          ? { kind: "self" as const, userId: review.viewer, name: "Sam" }
          : { kind: "genie" as const, actorId: address };
        if (action.kind === "address") review.threads[0].recipient = recipient(action.address);
        if (action.kind === "create" || action.kind === "reply") {
          const msg = { id: crypto.randomUUID(), userId: review.viewer, author: "Sam", createdAt: new Date().toISOString(), body: action.body };
          if (action.kind === "create") review.threads.push({ id: crypto.randomUUID(), anchor: action.anchor, recipient: recipient(action.address), resolved: false, messages: [msg] });
          else review.threads[0].messages.push(msg);
        }
        if (action.kind === "attach") review.threads[0].anchor = action.anchor;
        if (action.kind === "resolve") review.threads[0].resolved = action.resolved;
      }
      return route.fulfill({ json: unavailable ? { ...review, genies: [] } : review });
    }
    if (url.pathname === "/api/rooms/" + roomId + "/messages") {
      const { content, uiSelectedBotActorId } = request.postDataJSON() as { content: string; uiSelectedBotActorId: string };
      assert.equal(uiSelectedBotActorId, genies[1].actorId);
      assert.ok(!content.includes("@nova"));
      assert.ok(!content.includes("breakfast"));
      token = content.match(/<suggestion-([a-f0-9-]+)>/)![1]!;
      return route.fulfill({ json: { accepted: true, messageId: 2, jobId: null, attachments: [], coalesced: false } });
    }
    if (url.pathname === "/api/sessions/latest") {
      assert.equal(url.searchParams.get("roomId"), roomId);
      return route.fulfill({ json: { session: null, messages: [
        { role: "assistant", authorAgentId: genies[0].agentId, content: "<suggestion-" + token + ">wrong</suggestion-" + token + ">" },
        { role: "assistant", authorAgentId: genies[1].agentId, content: "<suggestion-" + token + ">evening</suggestion-" + token + ">" },
      ] } });
    }
    return route.abort();
  });
  await page.addInitScript(html => {
    if (window === window.top) localStorage.setItem("nautilo-html-text-prototype", html);
  }, source);
  await page.goto("http://127.0.0.1:5241/?comments");
  const frame = page.frameLocator('iframe[title="Edit HTML text"]');
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const text = page.getByLabel("Comment text");
  const canonical = page.getByTestId("canonical-source");
  await frame.locator("p[tabindex]").first().click();
  const selectWord = () => frame.locator("em").first().evaluate(element => {
    const range = element.ownerDocument.createRange();
    range.selectNodeContents(element);
    const selection = element.ownerDocument.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await selectWord();
  await page.keyboard.press("Control+Alt+m");
  await text.waitFor();
  await button("Cancel").click();
  assert.equal(review.threads.length, 0);
  await selectWord();
  await button("Comment").click();
  const picker = page.getByRole("combobox", { name: "Address to" }).first();
  assert.equal(await picker.inputValue(), "me");
  await text.fill("Try the end of the day. See @nova");
  await button("Post comment").click();
  await button("Reply…").click();
  await text.fill("Agreed.");
  reject = true;
  await button("Reply").click();
  await page.getByRole("alert").waitFor();
  assert.equal(await text.inputValue(), "Agreed.");
  await page.getByTitle("Refresh comments").click();
  await button("Reply").click();
  await page.getByText("Agreed.", { exact: true }).waitFor();
  assert.equal(await canonical.textContent(), source);
  await page.getByTitle("Resolve", { exact: true }).click();
  await button("Resolved 1").click();
  await page.getByTitle("Reopen").click();
  await button("Open 1").click();
  await button("Reopen saved").click();
  await page.getByTitle("Open comment on “morning”").click();
  await page.getByText("Agreed.", { exact: true }).waitFor();
  const highlight = await frame.locator("body").evaluate(el => {
    const view = el.ownerDocument.defaultView as Window & typeof globalThis;
    return Array.from(view.CSS.highlights.get("nautilo-comment-current") ?? []).map(r => (r as Range).toString());
  });
  assert.deepEqual(highlight, ["morning"]);
  assert.equal(await picker.inputValue(), "me");
  assert.equal(await page.getByRole("button", { name: /^Ask / }).count(), 0);
  await picker.selectOption(genies[0].actorId);
  await button("Ask Nova").waitFor();
  await picker.selectOption("me");
  await button("Ask Nova").waitFor({ state: "detached" });
  assert.equal(token, "");
  await picker.selectOption(genies[1].actorId);
  await button("Ask Lyra").click();
  assert.equal(token, "");
  unavailable = true;
  await button("Send to Lyra").click();
  await page.getByText(/Nothing was sent/).waitFor();
  assert.equal(token, "");
  unavailable = false;
  await button("Ask Lyra").click();
  await button("Send to Lyra").click();
  await button("Check for suggestion").click();
  await button("Apply to draft").click();
  assert.equal(await canonical.textContent(), source.replace("morning", "evening"));
  await page.getByText("Passage changed or ambiguous.", { exact: false }).waitFor();
  await button("Undo").click();
  assert.equal(await canonical.textContent(), source);
  await page.setViewportSize({ width: 620, height: 800 });
  const panel = await page.getByRole("complementary").boundingBox();
  const editor = await page.locator("iframe").boundingBox();
  assert.ok(panel && editor && panel.y >= editor.y + editor.height - 1);
  await button("Redo").click();
  await page.getByText("Passage changed or ambiguous.", { exact: false }).waitFor();
  await page.locator(".review-card").getByRole("button", { name: "Reattach" }).click();
  await frame.locator("p[tabindex]").first().click();
  await selectWord();
  await button("Reattach").first().click();
  await page.getByTitle("Open comment on “evening”").waitFor();
  assert.equal(review.threads[0].anchor.quote, "evening");
  assert.equal(await canonical.textContent(), source.replace("morning", "evening"));
  await button("Source").click();
  await button("Text").click();
  await page.getByTitle("Open comment on “evening”").waitFor();
  assert.equal(await canonical.textContent(), source.replace("morning", "evening"));

  // A long discussion must scroll inside its own pane, including in stacked mode.
  await page.setViewportSize({ width: 1280, height: 800 });
  const sample = review.threads[0];
  for (let i = 0; i < 12; i++) {
    review.threads.push({ ...sample, id: crypto.randomUUID(), anchor: { ...sample.anchor, quote: "Comment " + i } });
  }
  if (!await page.locator(".html-review").isVisible()) await button("Comments 1").click();
  await page.getByTitle("Refresh comments").click();
  await page.locator("section.review-card").nth(12).waitFor();
  const list = page.locator(".review-list");
  const toolbar = button("Comment");
  const tabs = page.locator(".review-tabs");
  const layout = page.locator(".html-review-layout");
  for (const width of [1280, 620]) {
    await page.setViewportSize({ width, height: 800 });
    const toolbarY = (await toolbar.boundingBox())!.y;
    const tabsY = (await tabs.boundingBox())!.y;
    const documentY = await frame.locator("body").evaluate(el => el.ownerDocument.defaultView!.scrollY);
    const size = await layout.evaluate(el => [el.clientHeight, el.scrollHeight]);
    assert.ok(size[1] <= size[0] + 1, "Discussion overflowed the editor: " + size.join(", "));
    assert.ok(await list.evaluate(el => el.scrollHeight > el.clientHeight));
    const box = (await list.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 400);
    await page.waitForFunction(() => document.querySelector(".review-list")!.scrollTop > 100, null, { timeout: 3000 });
    assert.equal(await frame.locator("body").evaluate(el => el.ownerDocument.defaultView!.scrollY), documentY);
    await page.getByTitle("Previous comment").click();
    await page.locator("section.review-card").last().locator("select").waitFor();
    await page.waitForFunction(() => {
      const last = document.querySelector(".review-card:last-child")!.getBoundingClientRect();
      const pane = document.querySelector(".review-list")!.getBoundingClientRect();
      return last.top < pane.bottom && last.bottom > pane.top;
    });
    await button("Reply…").click();
    await text.waitFor();
    assert.equal(await text.evaluate(el => el === document.activeElement), true);
    assert.equal((await toolbar.boundingBox())!.y, toolbarY);
    await button("Cancel").click();
    assert.equal((await tabs.boundingBox())!.y, tabsY);
    await page.getByTitle("Next comment").click();
    await page.waitForFunction(() => document.querySelector(".review-list")!.scrollTop < 20);
  }
  console.log("HTML comment browser checks passed");
} finally { await browser.close(); }
