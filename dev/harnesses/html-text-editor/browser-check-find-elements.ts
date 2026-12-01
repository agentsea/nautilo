import { strict as assert } from "node:assert";
import { chromium } from "playwright";

const pill = '<a href="#later"><b>30%</b> Sample forecast</a>';
const group = '<div class="items">' + pill + '<a href="#other">Other item</a></div>';
const figure = '<figure><svg width="220" height="60"><text x="10" y="25">Throughput chart</text></svg><figcaption>Figure notes</figcaption></figure>';
const callout = '<div class="note"><b>Note</b> a detail</div>';
const html = '<p>First <em>sample</em> forecast</p><!--keep-->' + group + figure + callout + '<p hidden>Sample forecast</p>';
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  await page.addInitScript(source => {
    if (window.top === window) localStorage.setItem("nautilo-html-text-prototype", source);
  }, html);
  await page.goto("http://127.0.0.1:5241");
  const frame = page.frameLocator('iframe[title="Edit HTML text"]');
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const sourceIs = (source: string) => page.waitForFunction(expected =>
    document.querySelector('[data-testid="canonical-source"]')?.textContent === expected, source);
  await frame.locator("p[tabindex]").first().click();
  await page.keyboard.press("ControlOrMeta+f");
  const find = page.getByRole("textbox", { name: "Find in document" });
  const status = page.getByRole("search").getByRole("status");
  await find.fill("SAMPLE forecast");
  await status.getByText("1 of 2").waitFor();
  await find.press("Enter"); await status.getByText("2 of 2").waitFor();
  await find.press("Enter"); await status.getByText("1 of 2").waitFor();
  await find.press("Shift+Enter"); await status.getByText("2 of 2").waitFor();
  await find.fill("throughput chart"); await status.getByText("1 of 1").waitFor();
  await frame.locator("svg text").evaluate(node => {
    const view = node.ownerDocument.defaultView as Window & typeof globalThis;
    const [range] = view.CSS.highlights.get("nautilo-find")!;
    if (!(range instanceof view.Range) || range.toString() !== node.textContent) throw Error("Chart label was not highlighted");
  });
  await find.fill("absent phrase"); await status.getByText("No matches").waitFor();
  await find.press("Escape"); await sourceIs(html);

  await button("Select element").click();
  for (const [selector, kind, removed] of [
    ["a b", "link", pill], ["a b", "group", group], ["svg text", "figure", figure], [".note b", "group", callout],
  ] as const) {
    await frame.locator("body[data-nautilo-html-picking]").waitFor();
    await frame.locator(selector).first().click();
    if (removed === group) await page.getByLabel("Selected element").selectOption({ label: "Group (enclosing)" });
    await button("Delete " + kind).click(); await sourceIs(html.replace(removed, ""));
    await button("Undo").click(); await sourceIs(html);
  }
  await button("Redo").click(); await sourceIs(html.replace(callout, ""));
  await button("Save").click(); await button("Reopen saved").click();
  await frame.locator("p[tabindex]").first().waitFor(); await sourceIs(html.replace(callout, ""));
  assert.equal(await frame.locator(".note").count(), 0);
  console.log("PASS: rendered-text find, chart labels, wraparound, exact element deletion, Undo, Redo, save and reopen");
} finally { await browser.close(); }
