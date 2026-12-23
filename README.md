# Meet Standup Spinner

A Chrome extension that picks who goes next in standup. A highlight bounces across everyone's live
video, slows down, and lands on someone. Each person is picked exactly once.

## Install (one time, only the host needs it)

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and pick this folder (`meet-standup-spinner`).
3. Pin the extension to the toolbar so it's easy to click.
4. Reload any Meet tabs that were already open.

## Running standup

1. Join the Meet. Switch the layout to **Tiled** (⋮ → Change layout) so everyone's tile is on screen.
2. Click the extension's toolbar icon to open the control panel.
3. Click **Open stage window**. A pop-out window shows everyone's faces in a clean grid.
4. In Meet: **Present now → A window → "Standup Spinner — Stage"**. Everyone now sees the stage.
5. Press **Space** in the stage window (or **Who's next?** in the panel) to spin.

### Controls (panel)

- **Who's next?** spins. The winner gets a glow and a "🎤 You're up!" banner, plus confetti.
- **Pool:** click a name to leave that person out (click again to bring them back). Right-click to rename
  someone if Meet's name comes through wrong (e.g. "You").
- **Speaking order:** click a name to put that person back in the pool.
- **Undo** removes the last pick (also ⌘Z / Ctrl+Z in the stage window).
- **Reset** (click twice) clears today's picks and skips.
- **Copy order** copies the day's speaking order, e.g. for Slack.
- 🔊 turns the tick and fanfare sounds on or off. They play on your computer only, not in the meeting.

People who join late are added to the pool automatically. Progress is saved per meeting link per day,
so reloading the tab keeps it, and the next day starts fresh.

## Tips and limitations

- **Keep the Meet window visible** (e.g. side by side with the stage). The stage reuses the live
  streams Meet is showing you. If Meet isn't showing someone's tile, their card shows a profile
  picture or initials instead of video.
- While you present, hide your own presentation tile in Meet so the faces stay large.
- Fast motion can look a bit choppy for viewers over screen sharing. The slow ending looks fine.
- Someone who leaves before their turn stays in the pool. Click the name to leave that person out (the
  chip has a dashed border when that person isn't on screen).
- It reads Meet's page structure (`data-participant-id` tiles). If Google changes Meet and the panel
  says nobody was found, that part of `content.js` (`scan()`, `readName()`) needs an update.
