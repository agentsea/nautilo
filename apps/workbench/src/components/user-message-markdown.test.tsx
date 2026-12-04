import "../../tests/bun-dom-preload.ts";
import { afterEach, describe, expect, test } from "bun:test";
import {
  AssistantRuntimeProvider,
  MessagePrimitive,
  ThreadPrimitive,
  useLocalRuntime,
  type ChatModelAdapter,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { cleanup, render, waitFor } from "@testing-library/react";
import type { FC } from "react";

import { UserText } from "./conversation";

const adapter: ChatModelAdapter = {
  async *run() {},
};

const UserMessage: FC = () => (
  <MessagePrimitive.Content components={{ Text: UserText }} />
);

function renderUserMessage(text: string) {
  const messages: ThreadMessageLike[] = [{ role: "user", content: text }];

  function Runtime() {
    const runtime = useLocalRuntime(adapter, { initialMessages: messages });
    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadPrimitive.Messages components={{ UserMessage }} />
      </AssistantRuntimeProvider>
    );
  }

  return render(<Runtime />);
}

afterEach(cleanup);

describe("UserText", () => {
  test("renders a single newline as a visible break within a paragraph", async () => {
    const view = renderUserMessage("First line\nSecond line");

    await waitFor(() => {
      const lineBreak = view.container.querySelector("p > br");
      expect(lineBreak?.previousSibling?.textContent).toBe("First line");
      expect(lineBreak?.parentElement?.lastChild?.textContent).toBe("Second line");
    });
  });

  test("renders consecutive Markdown table rows as a table", async () => {
    const view = renderUserMessage("| Item | Status |\n| --- | --- |\n| Draft | Ready |");
    const table = await waitFor(() => view.getByRole("table"));

    expect(table.querySelectorAll("tr")).toHaveLength(2);
    expect(table.querySelector("td")?.textContent).toBe("Draft");
  });

  test("preserves the contents of fenced code", async () => {
    const view = renderUserMessage("```\nfirst\nsecond\n```");

    await waitFor(() => {
      expect(view.container.querySelector("pre code")?.textContent).toBe("first\nsecond\n");
    });
  });

  test("renders a bare HTTPS URL as a link opened outside the current window", async () => {
    const url = "https://example.com/project/specs/plan.md";
    const view = renderUserMessage(`New spec: ${url}`);
    const link = await waitFor(() => view.getByRole("link", { name: url }));

    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  test("does not turn a plain document filename into a web link", async () => {
    const view = renderUserMessage("Open @mini-cloud-master-plan.md");

    await waitFor(() => {
      expect(view.getByText("Open @mini-cloud-master-plan.md")).toBeTruthy();
    });
    expect(view.queryByRole("link")).toBeNull();
  });
});
