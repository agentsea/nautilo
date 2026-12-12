import { reapplyHappyDomGlobals } from "../bun-dom-preload";
import userEvent from "@testing-library/user-event";
import { expect, mock, test } from "bun:test";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { useReaderFind } from "../../src/components/work-surface/use-reader-find";

function Reader({ id }: { id: string }) {
  const find = useReaderFind("html", id, id);
  return <section ref={find.surface}>
    <button ref={find.button} disabled={!find.ready} onClick={find.openFind}>Find</button>
    {find.bar}
    <div ref={find.content}><iframe title="Document" sandbox="allow-scripts" /></div>
  </section>;
}

test("only the current HTML document can connect Find and receive its search", async () => {
  reapplyHappyDomGlobals();
  const user = userEvent.setup({ document });
  const view = render(<Reader id="first" />);
  const frame = view.getByTitle("Document") as HTMLIFrameElement;
  const button = view.getByRole("button", { name: "Find" }) as HTMLButtonElement;
  const port = { postMessage: mock(), close: mock(), onmessage: null as ((event: MessageEvent) => void) | null };
  function ready(source: Window | null, id: string) {
    const event = new window.MessageEvent("message", { data: { type: "nautilo.reader.find.ready", id }, origin: "null" });
    Object.defineProperties(event, { source: { value: source }, ports: { value: [port] } });
    fireEvent(window, event);
  }
  try {
    await act(() => new Promise<void>(resolve => frame.addEventListener("load", () => resolve(), { once: true })));
    ready(window, "first");
    ready(frame.contentWindow, "previous");
    expect(button.disabled).toBe(true);
    ready(frame.contentWindow, "first");
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    const input = view.getByRole("textbox", { name: "Find in document" });
    await user.type(input, "tide");
    expect(port.postMessage).toHaveBeenCalledWith({ query: "tide" });
    act(() => port.onmessage?.(new window.MessageEvent("message", { data: { query: "tide", current: 0, total: 2 } })));
    await waitFor(() => expect(view.getByRole("status").textContent).toBe("1 of 2"));
    view.rerender(<Reader id="second" />);
    expect(view.queryByRole("textbox")).toBeNull();
    ready(frame.contentWindow, "first");
    expect(button.disabled).toBe(true);
  } finally {
    view.unmount();
  }
});
