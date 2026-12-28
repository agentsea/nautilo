import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronUp, MessageSquarePlus, MessageSquareText, Pencil, RefreshCw, RotateCcw, Sparkles, Trash2, UserRound, X } from "lucide-react";
import type { HtmlCommentAnchor, HtmlCommentMutation, HtmlComments, HtmlCommentThread } from "@nautilo/types";
import { captureComment, rangeResolver } from "./html-comment-anchors";
import type { HtmlCommentClient } from "./html-comment-client";
import "./html-comments.css";

type Props = {
  client: HtmlCommentClient;
  doc: Document | null;
  toolbar: HTMLDivElement | null;
  apply: (anchor: HtmlCommentAnchor, proposal: string) => boolean;
};
type Draft =
  | { kind: "create"; anchor: HtmlCommentAnchor; address: string }
  | { kind: "reply"; thread: string }
  | { kind: "edit"; thread: string; message: string };
type Proposal = { thread: string; token?: string; text: string; agentId: string };

function RecipientPicker({ review, value, disabled, onChange, other }: {
  review: HtmlComments; value: string; disabled: boolean; onChange: (value: string) => void; other?: string;
}) {
  const genie = review.genies.find(g => g.actorId === value);
  return <label className="review-address">
    {genie ? <Sparkles size={14} /> : <UserRound size={14} />}
    Address to
    <select value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {!value && <option value="" disabled>Choose recipient</option>}
      {value && value !== "me" && !genie && <option value={value} disabled>{other ?? "Genie unavailable"}</option>}
      <option value="me">Me</option>
      {review.genies.length > 0 && <optgroup label="Genies in this Room">
        {review.genies.map(g => <option key={g.actorId} value={g.actorId}>
          {g.name}{g.handle ? " · @" + g.handle : ""}
        </option>)}
      </optgroup>}
    </select>
  </label>;
}

// scrollIntoView also scrolls the Workbench and can hide the editor toolbar.
function revealCurrentCard(list: HTMLDivElement | null) {
  const card = list?.querySelector('.review-card[aria-current="true"]');
  if (!list || !card) return;
  const pane = list.getBoundingClientRect();
  const rect = card.getBoundingClientRect();
  if (rect.top < pane.top || rect.height > pane.height) {
    list.scrollTop += rect.top - pane.top;
  } else if (rect.bottom > pane.bottom) {
    list.scrollTop += rect.bottom - pane.bottom;
  }
}

const actionClass = "rounded p-1.5 hover:bg-background-element disabled:opacity-40";

function failure(error: unknown) {
  const status = (error as { status?: number })?.status;
  if (status === 404) return "Open this HTML file from a Room where it is shared.";
  if (status === 401 || status === 403) return "Check your Room membership and permission to edit this file.";
  if (status === 501) return "Comments are unavailable in this encryption mode.";
  if (status === 409) return "Comments changed. Refresh and review your draft before trying again.";
  return "Could not confirm comment status. Refresh before trying again.";
}

export function HtmlCommentPanel({ client, doc, toolbar, apply }: Props) {
  const [review, setReview] = useState<HtmlComments>();
  const [opened, setOpened] = useState(false);
  const [resolved, setResolved] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [proposal, setProposal] = useState<Proposal>();
  const [confirm, setConfirm] = useState<string>();
  const [attach, setAttach] = useState<string>();
  const [missing, setMissing] = useState<Set<string>>(new Set());
  const margin = useRef<HTMLDivElement>(null);
  const ranges = useRef(new Map<string, Range>());
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const request = useRef(0);
  const threads = review?.threads.filter(t => t.resolved === resolved) ?? [];
  const count = review?.threads.filter(t => !t.resolved).length ?? 0;
  const active = threads.find(t => t.id === selected) ?? threads[0];

  const refresh = useCallback(async () => {
    const turn = ++request.current;
    setBusy(true);
    try {
      const next = await client.read();
      if (turn !== request.current) return;
      setReview(next);
      setError("");
      setProposal(undefined);
      setConfirm(undefined);
    } catch (err) {
      if (turn !== request.current) return;
      setReview(undefined);
      setError(failure(err));
    } finally {
      if (turn === request.current) setBusy(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    return () => { request.current++; };
  }, [refresh]);

  const write = async (action: HtmlCommentMutation["action"]) => {
    if (!review || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const next = await client.write(review.roomId, { action, version: review.version });
      setReview(next);
      setError("");
      setConfirm(undefined);
      setAttach(undefined);
      setProposal(undefined);
      if (action.kind === "create") {
        setSelected(next.threads[0]?.id);
        list.current?.scrollTo(0, 0);
      }
      if (action.kind === "create" || action.kind === "edit" || action.kind === "reply") {
        setBody("");
        setDraft(undefined);
      }
      if (action.kind === "resolve") setNotice(action.resolved ? "Comment resolved." : "Comment reopened.");
    } catch (err) {
      setError(failure(err));
      if ([401, 403, 404].includes((err as { status?: number })?.status ?? 0)) setReview(undefined);
    } finally { setBusy(false); }
  };

  const choose = useCallback((id: string, jump = true) => {
    setOpened(true);
    setSelected(id);
    setConfirm(undefined);
    setNotice("");
    if (jump) {
      const range = ranges.current.get(id);
      if (range && doc?.defaultView) {
        const rect = range.getBoundingClientRect();
        doc.defaultView.scrollBy(0, rect.top + rect.height / 2 - doc.defaultView.innerHeight / 2);
      }
    }
    requestAnimationFrame(() => revealCurrentCard(list.current));
  }, [doc]);

  // Focus, formatting and undo can replace nodes even when the text has not changed.
  // Highlights live only on the preview window and never enter the saved source.
  useEffect(() => {
    const win = doc?.defaultView as (Window & typeof globalThis) | null;
    if (!doc || !win || !review || (!review.threads.length && !draft)) return;
    const registry = win.CSS?.highlights;
    const positionMarkers = () => {
      if (!margin.current) return;
      const markers = Array.from(margin.current.querySelectorAll("button")).map(button => ({
        button, top: ranges.current.get(button.value)?.getBoundingClientRect().top,
      }));
      let bottom = 0;
      for (const { button, top } of markers.sort((a, b) => (a.top ?? 0) - (b.top ?? 0))) {
        button.hidden = top === undefined || top < 0 || top >= win.innerHeight;
        if (button.hidden) continue;
        const y = Math.max(bottom, top ?? 0);
        button.style.top = String(y) + "px";
        bottom = y + button.offsetHeight;
      }
    };
    const update = () => {
      const resolve = rangeResolver(doc);
      const next = new Map<string, Range>();
      const lost = new Set<string>();
      const ordinary: Range[] = [];
      const current: Range[] = [];
      for (const thread of review.threads) {
        const range = resolve(thread.anchor);
        if (!range) { lost.add(thread.id); continue; }
        if (thread.resolved && !(opened && resolved && active?.id === thread.id)) continue;
        next.set(thread.id, range);
        if (opened && active?.id === thread.id && draft?.kind !== "create") current.push(range);
        else ordinary.push(range);
      }
      if (draft?.kind === "create") {
        const range = resolve(draft.anchor);
        if (range) current.push(range);
      }
      ranges.current = next;
      positionMarkers();
      setMissing(lost);
      if (registry && win.Highlight) {
        registry.set("nautilo-comments", new win.Highlight(...ordinary));
        registry.set("nautilo-comment-current", new win.Highlight(...current));
      }
    };
    const click = (event: MouseEvent) => {
      if (!doc.getSelection()?.isCollapsed) return;
      for (const [id, range] of ranges.current) {
        if (Array.from(range.getClientRects()).some(r => event.clientX >= r.left && event.clientX <= r.right &&
          event.clientY >= r.top && event.clientY <= r.bottom)) {
          setResolved(!!review.threads.find(t => t.id === id)?.resolved);
          choose(id, false);
          break;
        }
      }
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(doc.body, { childList: true, subtree: true, characterData: true });
    win.addEventListener("scroll", positionMarkers, true);
    win.addEventListener("resize", positionMarkers);
    const resize = new ResizeObserver(positionMarkers);
    resize.observe(doc.body);
    doc.addEventListener("click", click);
    return () => {
      observer.disconnect();
      resize.disconnect();
      win.removeEventListener("scroll", positionMarkers, true);
      win.removeEventListener("resize", positionMarkers);
      doc.removeEventListener("click", click);
      registry?.delete("nautilo-comments");
      registry?.delete("nautilo-comment-current");
      ranges.current.clear();
    };
  }, [doc, review, choose, active?.id, draft, opened, resolved]);

  const begin = () => {
    setOpened(true);
    if (!doc || !review || busy) return;
    if (draft) {
      input.current?.focus({ preventScroll: true });
      revealCurrentCard(list.current);
      return;
    }
    const anchor = captureComment(doc);
    if (!anchor) {
      setNotice("Select a distinct passage within one text area. Include nearby words if the passage repeats.");
      return;
    }
    setNotice("");
    if (attach) { void write({ kind: "attach", thread: attach, anchor }); return; }
    setResolved(false);
    setDraft({ kind: "create", anchor, address: "me" });
  };
  const beginRef = useRef(begin);
  beginRef.current = begin;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === "KeyM") {
        e.preventDefault();
        e.stopPropagation();
        beginRef.current();
      }
    };
    doc?.addEventListener("keydown", key, true);
    return () => doc?.removeEventListener("keydown", key, true);
  }, [doc]);
  useEffect(() => {
    if (!opened) return;
    if (draft) input.current?.focus({ preventScroll: true });
    revealCurrentCard(list.current);
  }, [draft, opened]);

  const move = (step: number) => {
    if (active) choose(threads[(threads.indexOf(active) + step + threads.length) % threads.length].id);
  };
  const cancel = () => { setBody(""); setDraft(undefined); };
  const submit = () => {
    if (draft && body.trim() && !busy && !error) void write({ ...draft, body: body.trim() });
  };
  const ask = async (thread: HtmlCommentThread, genie: HtmlComments["genies"][number]) => {
    if (!review || busy) return;
    setBusy(true);
    setNotice("");
    try {
      const token = await client.ask(review, thread);
      if (!token) {
        setProposal(undefined);
        setNotice("Nothing was sent. Refresh comments to check the thread and recipient.");
        return;
      }
      setProposal({ thread: thread.id, token, text: "", agentId: genie.agentId });
      setNotice("Sent to " + genie.name + ". Check for a reply when ready.");
    } catch {
      setNotice("Could not confirm the Genie request. Check the Room before sending again.");
    } finally { setBusy(false); }
  };
  const check = async () => {
    if (!proposal?.token || !review || busy) return;
    setBusy(true);
    try {
      const text = await client.suggestion(review.roomId, proposal.token, proposal.agentId);
      if (text) { setProposal({ ...proposal, text }); setNotice("Review the suggested text before applying it."); }
      else setNotice("No matching suggestion yet. Check again or paste the reply from the Room.");
    } catch { setNotice("Could not read the reply. You can paste it from the Room."); }
    finally { setBusy(false); }
  };
  const buttons = <>
    <button className={actionClass + " inline-flex items-center gap-1 text-[var(--accent)]"}
      title="Comment on selected text (⌘/Ctrl+Alt+M)" aria-keyshortcuts="Meta+Alt+M Control+Alt+M"
      onMouseDown={e => e.preventDefault()} onClick={begin}><MessageSquarePlus size={16} />{attach ? "Reattach" : "Comment"}</button>
    <button className={actionClass + " inline-flex items-center gap-1 aria-pressed:bg-background-element"}
      aria-pressed={opened} onClick={() => setOpened(!opened)}><MessageSquareText size={16} />Comments {count || ""}</button>
  </>;
  return <>
    {toolbar && createPortal(buttons, toolbar)}
    {doc && count > 0 && <div ref={margin} className="html-review-margin">
      {review?.threads.filter(t => !t.resolved).map(t =>
        <button type="button" value={t.id} key={t.id} aria-pressed={opened && active?.id === t.id}
          title={"Open comment on “" + t.anchor.quote + "”"} onClick={() => { setResolved(false); choose(t.id); }}>
          <MessageSquareText size={15} />
        </button>)}
    </div>}
    {opened && <aside aria-label="HTML comments" className="html-review">
      <div className="review-row">
        <strong className="mr-auto text-base">Comments</strong>
        <button title="Refresh comments" disabled={busy} onClick={() => void refresh()}><RefreshCw size={15} /></button>
        <button title="Previous comment" disabled={threads.length < 2} onClick={() => move(-1)}><ChevronUp size={17} /></button>
        <button title="Next comment" disabled={threads.length < 2} onClick={() => move(1)}><ChevronDown size={17} /></button>
        <button title="Close comments" onClick={() => setOpened(false)}><X size={17} /></button>
      </div>
      {error && <p role="alert">{error}</p>}
      {review && <>
        <p className="review-room">Shared in {review.roomLabel}</p>
        <div className="review-tabs">{[false, true].map(done =>
          <button key={String(done)} aria-pressed={resolved === done} onClick={() => {
            setResolved(done); setSelected(undefined); setNotice(""); setConfirm(undefined); list.current?.scrollTo(0, 0);
          }}>{done ? "Resolved" : "Open"} <span>{done ? review.threads.length - count : count}</span></button>)}</div>
      </>}
      {busy && <p role="status">Working…</p>}
      {notice && <p role="status">{notice}</p>}
      {attach && <p>Select the new passage, then choose Reattach in the toolbar. <button onClick={() => setAttach(undefined)}>Cancel</button></p>}
      <div className="review-list" ref={list}>
        {draft && <div className="review-card" aria-current="true">
          <blockquote>{draft.kind === "create" ? draft.anchor.quote : review?.threads.find(t => t.id === draft.thread)?.anchor.quote}</blockquote>
          {draft.kind === "create" && review && <>
            <RecipientPicker review={review} value={draft.address} disabled={busy}
              onChange={address => setDraft({ ...draft, address })} />
            <small>{draft.address === "me" ? "A reminder for you, visible to this Room." : "Post first, then choose whether to ask for a suggestion."}</small>
          </>}
          <textarea aria-label="Comment text" ref={input} placeholder={draft.kind === "reply" ? "Reply…" : "Add a comment…"}
            value={body} disabled={busy} onChange={e => setBody(e.target.value)} onKeyDown={e => {
              if (e.key === "Escape" && !busy) cancel();
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
            }} />
          <div className="review-row justify-end">
            <button disabled={busy} onClick={cancel}>Cancel</button>
            <button className="review-submit" disabled={!body.trim() || busy || !!error || !review} onClick={submit}>
              {draft.kind === "edit" ? "Save" : draft.kind === "reply" ? "Reply" : "Post comment"}</button>
          </div>
        </div>}
        {review && !threads.length && !draft && <p>{resolved ? "No resolved comments." : "Select text and choose Comment to start a discussion."}</p>}
        {review && threads.map(thread => {
          const id = thread.id;
          const current = active?.id === id;
          const locked = busy || !!error || !!draft;
          const first = thread.messages[0];
          const recipient = thread.recipient;
          const address = recipient?.kind === "self" && recipient.userId === review.viewer ? "me"
            : recipient?.kind === "genie" ? recipient.actorId : "";
          const other = recipient?.kind === "self" && recipient.userId !== review.viewer ? recipient : null;
          const genie = review.genies.find(g => g.actorId === address);
          const addressedName = other?.name ?? (address === "me" ? "Me" : genie?.name ?? "Genie unavailable");
          return <section className="review-card" key={id} aria-current={current && !draft}>
            <div className="review-row">
              <span className="review-avatar">{first.author[0]?.toUpperCase()}</span>
              <button className="review-author" onClick={() => choose(id)}>
                <strong>{first.author}</strong><time>{new Date(first.createdAt).toLocaleString()}</time>
              </button>
              <button title={resolved ? "Reopen" : "Resolve"} disabled={locked}
                onClick={() => void write({ kind: "resolve", thread: id, resolved: !resolved })}>
                {resolved ? <RotateCcw size={16} /> : <Check size={17} />}</button>
            </div>
            {current && !resolved
              ? <RecipientPicker review={review} value={other?.userId ?? address} disabled={locked}
                  {...(other && { other: other.name })}
                  onChange={address => void write({ kind: "address", thread: id, address })} />
              : recipient && <small>For {addressedName}</small>}
            <button className="review-quote" onClick={() => choose(id)}>{thread.anchor.quote}</button>
            {missing.has(id) && <div>Passage changed or ambiguous. <button disabled={locked} onClick={() => setAttach(id)}>Reattach</button></div>}
            {(current ? thread.messages : [first]).map((message, index) =>
              <div className="review-message" key={message.id}>
                {index > 0 && <strong>{message.author} <time>{new Date(message.createdAt).toLocaleString()}</time></strong>}
                <p>{message.body}{message.editedAt && <small> (edited)</small>}</p>
                {current && message.userId === review.viewer && <div className="review-row justify-end">
                  <button title="Edit comment" disabled={locked} onClick={() => {
                    setBody(message.body); setDraft({ kind: "edit", thread: id, message: message.id });
                  }}><Pencil size={14} /></button>
                  {confirm === message.id
                    ? <><button onClick={() => setConfirm(undefined)}>Cancel</button><button disabled={locked}
                        onClick={() => void write({ kind: "delete", thread: id, message: message.id })}>
                        {index ? "Delete reply" : "Delete entire thread"}</button></>
                    : <button title="Delete comment" disabled={locked} onClick={() => setConfirm(message.id)}><Trash2 size={14} /></button>}
                </div>}
              </div>)}
            {!current && <button onClick={() => choose(id)}>Open thread ({thread.messages.length})</button>}
            {current && !resolved && <>
              <button className="review-reply" disabled={locked}
                onClick={() => setDraft({ kind: "reply", thread: id })}>Reply…</button>
              {genie && (proposal?.thread !== id
                ? <button className="review-ask" disabled={locked || missing.has(id)} onClick={() => setProposal({ thread: id, text: "", agentId: genie.agentId })}>
                    <Sparkles size={15} />Ask {genie.name}</button>
                : <div className="review-genie">
                  {!proposal.token ? <>
                    <p>Ask <strong>{genie.name}</strong> for a suggested replacement? Everyone in <strong>{review.roomLabel}</strong> can read the passage, comments and reply.</p>
                    <button className="review-ask" disabled={locked} onClick={() => void ask(thread, genie)}>Send to {genie.name}</button>
                  </> : <>
                    <button className="review-ask" disabled={locked} onClick={() => void check()}>Check for suggestion</button>
                    <textarea aria-label="Suggested replacement" placeholder={"Or paste the reply from " + genie.name + "…"} value={proposal.text}
                      onChange={e => setProposal({ ...proposal, text: e.target.value })} />
                    <button className="review-submit" disabled={locked || !proposal.text.trim() || missing.has(id)} onClick={() => {
                      if (!apply(thread.anchor, proposal.text)) {
                        setNotice("Cannot safely replace this passage. Check for changes or edit across formatting boundaries by hand.");
                        return;
                      }
                      setProposal(undefined);
                      setNotice("Applied to your draft. Save and resolve when ready. Undo restores the original text.");
                    }}>Apply to draft</button>
                  </>}
                  <button disabled={busy} onClick={() => setProposal(undefined)}>Dismiss</button>
                </div>)}
            </>}
          </section>;
        })}
      </div>
    </aside>}
  </>;
}
