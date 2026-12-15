# W0 hallway test: script

The clickable prototype from W0 (branch `spike/work-w0`) runs in demo mode on the mock backend. Five
people, about 20 minutes each, one at a time. The goal is to find where people hesitate. Each task is
phrased as a goal. Don't name buttons or say where things are.

## Setup

```sh
cd apps/web
VITE_PINGO_MOCK=1 bun run dev        # then open http://localhost:5173
```

- Use Chromium, with a window of 1440 × 900 or larger. Demo mode hasn't been tried in the desktop app.
- **Reset between testers by reloading the page.** The mock keeps everything in memory, so a reload brings
  back the seed data.
- Before the first tester, join a call once and finish the sound check. It's remembered per browser, so
  testers go straight into the call.
- Start each session on `#design-studio`.

## The six tasks

Read each one aloud. Hand over the mouse and keyboard. Don't help unless the tester is stuck for more than
a minute, and note that you helped.

1. **Message → task.** "Sofia's message about pulling up a chair is something the team should actually
   do. Make sure it doesn't get lost, and give it a title that says what to do."
2. **Board.** "Find where the team's tasks for this room are tracked, and show that someone has started
   on the one you just made." Then: "Oops, you didn't mean to do that. Put it back."
   (The room has one board, Design. #the-build has Releases, and the Roadmap board isn't in any room.)
3. **Peek and comment.** "Ask Sofia, on that task, whether she can pair on it Friday, and make her the
   owner."
4. **Page with a task embed.** "Start a short plan for this room called 'Call polish plan', with a heading
   and a checklist, and mention the task in it, so anyone reading the plan can see how it's going." Then:
   "Mark the task as done. Does the plan show that?"
5. **Meeting notes.** "Maya, Leo and Sofia are in a call in this room. Join them and start notes for the
   meeting." Then: "Where would someone who missed the call find those notes?"
6. **A second board.** "The team wants a separate board for the launch, with a 'Blocked' column, that
   shows up in this room next to the existing one. Set it up and put one task on it." Then: "Show the
   launch board inside the plan page from task 4."

## What to watch for

For each task, note:

- the time to complete it, and whether you had to help;
- the first place the tester looked or clicked;
- what they said out loud: confusion, surprise, delight.

Specific questions:

| Task | Watch for |
|---|---|
| 1 | Do they find the "Create task" icon in the hover toolbar? Do they notice the chip under the message and the panel that opened? Does the automatic title (the message's first sentence) confuse them? |
| 2 | Do they find the Board tab, or go to "Boards" in the sidebar first? Do they drag, or use the Status field in the panel? Do they see the Undo toast? |
| 3 | Do they understand the comments are a conversation (a Pingo room)? Do they find the Assignee field? |
| 4 | New page from the Docs tab or from the sidebar "+"? Do they find the `/` menu, markdown shortcuts or the block handle for the heading and checklist? Do they find `#` (or `/task`)? Do they notice that the chip updates? |
| 5 | Do they find "Meeting notes" on the call screen or in the Call Pill? Do they find the chip posted in chat afterwards? |
| 6 | Do they start from the sidebar's Boards "+" or from the room's Board tab? Do they find the "Shows in" room picker? Do columns feel editable (double-click, "Add column")? Do they find the board in the `/` menu, and expect the embed to be live? |

## Afterwards

Ask three questions:

- "What was the hardest part?"
- "Was anything where you didn't expect it?"
- "Would you use this instead of what you use now for tasks and notes? Why, or why not?"

Write up the results in `docs/spikes/W0.md` §4: per task, completed alone / completed with help / failed,
plus the top three problems. Feed them into W1's UI work.

## Known prototype limits

Tell testers these up front if they ask:

- Data isn't saved. A reload resets everything.
- No other people act live. Cards only move when you move them.
- In demo mode the editor has no collaboration cursors. The W0 co-editing spike covers that separately.
- There's no `/task` in the composer, no `C` quick-add, and no palette entries for tasks or pages yet.
