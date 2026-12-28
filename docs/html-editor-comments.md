# Comments in the Workspace HTML editor

Workbench and Desktop use the same HTML Text surface. Select a passage in
one editable text area and choose **Comment**, or press Cmd/Control + Alt + M.
The panel names the Room that will see the discussion. With autosave off,
reviewers can still see the selected quotation and adjacent words as soon
as a comment is posted, even if the author subsequently discards the edit.

## Review and recovery

- Click a highlighted passage or its margin icon to open the thread. Use the
  arrow buttons to navigate. On narrow surfaces the panel sits under the page.
- Use **Refresh comments** to read changes from other participants. A stale
  write leaves the draft available for review. If the connection drops during a
  write, refresh and check whether it arrived before submitting again.
- Authors can edit or delete their own messages. Deleting the first message
  deletes the thread, including replies, after confirmation. A reviewer with
  file write permission can resolve, reopen and reattach threads.
- The editor matches the quote and its neighboring words within a single
  region. It rebuilds CSS highlights when Lexical replaces text nodes. If the
  target is missing or ambiguous, the original quote stays in the sidebar.
  Choose **Reattach**, select the new text and choose **Reattach** in the toolbar.
  Text selections across separate areas or line breaks are unsupported.
- Saving HTML, copying a passage and switching to Source leave review
  metadata out of the document. Document Undo and Redo apply to text edits.
  Comment actions have their own persistence and are independent of those edits.

## Addressing a comment

Use **Address to** when composing a comment or viewing an open thread.
**Me** saves a reminder for you. Other Room members see your name on it.
The comment stays visible to the Room. Older threads without a recipient
show **Choose recipient** until someone picks one.

Choose a Genie by name and handle from the current Room. Changing the
recipient saves that choice for the thread. It sends no chat message.
If a Genie is missing or muted, refresh comments and choose an available
recipient.

For a suggested rewrite, choose **Ask** followed by the Genie's name, then
confirm **Send**. The passage and discussion go to the named Genie in ordinary
Room chat. Everyone in the Room can read them and the reply. Provider charges
may apply. No file attachment is added. **Check for suggestion** looks for
the selected Genie's answer with the matching request marker in recent Room
history. You can also paste a reply. The pending marker lasts only while
the proposal stays open.

**Apply to draft** accepts plain text in one current source run, escapes it
and records an ordinary undoable edit. Review a passage spanning several
formatting runs by hand. Save and resolve separately. Deleting a comment
does not retract a message already posted to the Room.

## Ownership and storage

The server supports ordinary HTML artifacts in plaintext-only mode. The
current Room must be attached to the artifact, and the caller needs a Human
session and a Genie context. Local files and protected documents have no
comment storage in this implementation. Authored pages cannot read the
review through the ordinary state bridge.

GET and POST on `/api/workspace/artifacts/:id/html-comments` use internal
artifact identity for authorization. The server derives authorship from the
session. Storage uses the existing Artifact State row for the Room namespace,
Genie, stable external artifact ID and a reserved editor key. The key includes
a control character disallowed by both public state bridges. A rename keeps
the same thread history. A copy has its own identity. The row follows
Artifact State retention, so detaching a file cuts access without purging it.

Every mutation checks the review version. The commit transaction acquires the
encryption policy fence, locks current Room authority and the exact attachment,
checks the version again, and writes the new review. Changes to membership,
attachment, policy or version can invalidate an in-flight write. There is no
database migration. Reverting the feature leaves existing review state in place.

## Verification

Run the focused server, database and editor tests from the repository root.

```sh
bun test packages/server/tests/unit/html-comments.test.ts packages/db/tests/unit/workspace-artifact-authority-locks.test.ts
bun test apps/workbench/tests/unit/html-comment-anchors.test.ts
bun run encryption:check
```

For the browser check, start the HTML editor harness with
`node_modules/.bin/vite --config dev/harnesses/html-text-editor/vite.config.mts`.
Run `bun dev/harnesses/html-text-editor/browser-check-comments.ts` in another
terminal. It uses Chrome with intercepted API responses and synthetic data.
A live qualification should use two signed-in reviewers in an isolated Room
and a designated Genie. Verify the visible audience, concurrent replies,
reopening after a rename, access withdrawal, and suggestion review before
accepting a release.
