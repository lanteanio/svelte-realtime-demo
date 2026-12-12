# Demo routes and behavior

## Routes

| Route | What a visitor can verify | Browser evidence |
|---|---|---|
| `/` | Create or open a board, observe occupancy on its card, and filter or open the demos in the gallery. | [Home](test/e2e/home.spec.js) / [cross-replica list](test/e2e/home.cluster.spec.js) |
| `/board/[slug]` | Two visitors opening the same board see one shared set of notes, timer and participants. See the controls below. | [Board](test/e2e/board.spec.js) / [cross-replica board](test/e2e/board.cluster.spec.js) |
| `/demos/alarms` | Replacing a pending alarm updates its countdown. Cancellation clears it and a due alarm appears in the fired log. | [Alarms](test/e2e/demos-alarms.spec.js) |
| `/demos/arena` | The camera's interest region culls remote entities and assigns visible entities to level-of-detail bands. The minimap and HUD follow that region as the visitor moves. | [Arena](test/e2e/demos-arena.spec.js) |
| `/demos/auctions` | A second visitor's eligible bid can win the seller's lot. A lot without bidders closes with its own outcome. | [Auctions](test/e2e/demos-auctions.spec.js) |
| `/demos/chaos` | Running a specified seed and drop configuration produces a visible decision sequence that can be compared on replay. | [Chaos](test/e2e/demos-chaos.spec.js) |
| `/demos/chat` | Room links open the selected conversation and membership changes update the corresponding occupancy. | [Chat directory](test/e2e/demos-chat.spec.js) |
| `/demos/chat/[roomId]` | Joined visitors see room messages in order. Other rooms have independent histories. The members-only room shows its denial and leaving releases membership. | [Chat conversation](test/e2e/demos-chat.spec.js) |
| `/demos/checkout` | Retrying an order with the same idempotency key increments its counter once. A distinct order can increment it again. | [Checkout](test/e2e/demos-checkout.spec.js) |
| `/demos/cluster-cron` | Each scheduled tick comes from one elected leader. The tick log, leader panel and roster identify the serving instances. | [Cluster cron](test/e2e/demos-cluster-cron.spec.js) |
| `/demos/collab-editor` | Edits made in either panel converge on the shared document. Compare a peer selection anchored in the CRDT with raw offsets as text changes. | [Editor](test/e2e/demos-collab-editor.spec.js) / [late join](test/e2e/demos-collab-editor.cluster.spec.js) |
| `/demos/counter-resume` | An offline visitor's counter freezes and catches up after reconnection. The ledger reports the filled gap. | [Counter resume](test/e2e/demos-counter-resume.spec.js) |
| `/demos/denials` | The visitor sees the authorized organization's log. Switching organization changes which subscription and RPC are denied. | [Denials](test/e2e/demos-denials.spec.js) |
| `/demos/effect` | An accepted order yields the displayed quantity and total plus a correlated audit entry and notification. | [Effects](test/e2e/demos-effect.spec.js) |
| `/demos/flags` | An operator's text and rollout changes reach subscribers. A visitor retains their rollout bucket across reads. | [Flags](test/e2e/demos-flags.spec.js) |
| `/demos/flash-sales` | Purchases conserve stock and sold counts. The outcome and activity feed identify which purchases succeeded. | [Flash sales](test/e2e/demos-flash-sales.spec.js) |
| `/demos/forget` | A visitor can create personal demo data and request its removal. Their session ends and the page reports the result. | [Forget](test/e2e/demos-forget.spec.js) |
| `/demos/from-seq` | Pause freezes the visible stream. Resume continues from the saved sequence and reports how the gap was recovered. | [Sequence replay](test/e2e/demos-from-seq.spec.js) |
| `/demos/jobs` | Submitted durable work reports its attempts and outcome. Fencing prevents stale completion. A reload after a lost acknowledgement recovers the submission from its receipt. | [Jobs](test/e2e/demos-jobs.spec.js) |
| `/demos/kanban` | Add, rename, move and delete cards across columns. A peer and a subsequent reload converge on the board order. | [Kanban](test/e2e/demos-kanban.spec.js) / [concurrent moves](test/e2e/demos-kanban.cluster.spec.js) |
| `/demos/lobbies` | A visitor can create a room, see its owner, join by share code, leave and rejoin. Occupancy counts active participants within the lobby cap. | [Lobbies](test/e2e/demos-lobbies.spec.js) |
| `/demos/multiplayer` | Two visitors exchange headline edits, normalized cursors, presence, typing and reactions and can see who holds the advisory lock. | [Multiplayer](test/e2e/demos-multiplayer.spec.js) |
| `/demos/news` | Form publications, the inbound webhook and the feed producer update the newsroom. Windowed and derived trending panels reflect accepted activity. | [Newsroom](test/e2e/demos-news.spec.js) |
| `/demos/notifications` | A sender can address a present recipient and receive a reply. Delivery and scheduled/cancelled work appear in the activity feed. | [Notifications](test/e2e/demos-notifications.spec.js) |
| `/demos/offline` | Posts made offline remain queued. On reconnect the other tab sees each accepted post once. | [Offline queue](test/e2e/demos-offline.spec.js) |
| `/demos/ops` | Counts identify the answering replica. Hidden tabs pause polls and refresh on visibility restoration. | [Operations](test/e2e/demos-ops.spec.js) |
| `/demos/outbound-webhooks` | An accepted order yields a verified delivery receipt with a stable idempotency key. Failed delivery retries, then appears in the dead-letter queue for replay. | [Outbound webhooks](test/e2e/demos-outbound-webhooks.spec.js) |
| `/demos/pagination` | Loading more advances the server cursor while live inserts arrive. Already displayed rows retain their order. | [Pagination](test/e2e/demos-pagination.spec.js) |
| `/demos/phases` | Detach releases the feed, attach loads intervening work, and publishing a pair delivers two ordered entries in the batch. A thrown batch drops its pending publications. | [Phases](test/e2e/demos-phases.spec.js) |
| `/demos/pressure` | Load controls report the counts they produced. Stale and missing measurements have distinct indicators. | [Pressure](test/e2e/demos-pressure.spec.js) |
| `/demos/privacy` | The raw aggregate follows mood submissions. The protected aggregate holds its last publication below the contributor threshold and adds noise when it publishes. A read-only visitor sees the last release after reconnecting, including a noisy zero. Empty and erased snapshots stay held. One identity counts as one contributor in a round. | [Privacy](test/e2e/demos-privacy.spec.js) |
| `/demos/schema-evolution` | The two versioned panels display their representation of the counter and communicate migration or unavailable state. | [Schema evolution](test/e2e/demos-schema-evolution.spec.js) |
| `/demos/shooter` | Local input moves the predicted player. Hits report the server's rewind measurement as simulated latency changes. | [Shooter](test/e2e/demos-shooter.spec.js) |
| `/demos/tenants` | Switching tenants changes the active pad. Posts remain visible to the matching tenant audience. | [Tenants](test/e2e/demos-tenants.spec.js) |
| `/demos/todos-rollback` | Todo changes appear optimistically. A forced server failure rolls the affected change back. | [Todos](test/e2e/demos-todos-rollback.spec.js) |
| `/demos/topk` | Speed and bias controls change the input. The four leaderboards rank it over sliding, tumbling and lifetime windows. | [Top-k](test/e2e/demos-topk.spec.js) |
| `/demos/upload` | An upload reports progress and byte/chunk totals. Uploading identical bytes reuses stored chunks. | [Uploads](test/e2e/demos-upload.spec.js) |


## Shared board and application shell

| Surface | Observable contract | Targeted evidence |
|---|---|---|
| Board cards and capacity | Creating a named board surfaces a card on the other visitor's home. Live occupancy changes when members enter and leave. The gallery receives counts on one board stream and recovers missed departures when it reconnects. Creation can be refused at capacity. | [Home](test/e2e/home.spec.js) / [multi-replica list](test/e2e/home.cluster.spec.js) / [capacity](test/e2e/board-capacity.spec.js) / [sustained occupancy and reconnect](test/e2e/home-renewal.cluster.spec.js) |
| Notes | Create a note at a canvas coordinate, edit and save text, change its color, drag, bring it forward and delete it. Persisted state survives reload and peer-visible changes arrive on the other browser. | [Note operations](test/e2e/note-operations.spec.js) / [color selection](test/e2e/note-color-selection.spec.js) / [realtime sync](test/e2e/realtime-sync.spec.js) |
| Board settings | Renaming the board and choosing a background update both visitors' views. | [Settings](test/e2e/board-settings.spec.js) / [two replicas](test/e2e/board.cluster.spec.js) |
| Canvas commands and deletion undo | Tidy, group by color or author, and shuffle rearrange notes. Within 30 seconds the deleting visitor can restore that note once, and the peer sees the restoration. Undo outside a text field applies only to deletion. | [Menu commands](test/e2e/fab-menu.spec.js) / [deletion undo](test/e2e/undo-redo.spec.js) |
| Timer and activity | The header and board card show the countdown to inactivity cleanup. An accepted edit resets the deadline. The activity ticker identifies recent actions, including a peer deleting a note. | [Board lifecycle](README.md#board-lifecycle) / [board](test/e2e/board.spec.js) / [activity](test/e2e/activity-ticker.spec.js) / [peer removal](test/e2e/board.cluster.spec.js) |
| Presence, identity and cursors | The board roster shows its occupants. Each peer draws the other's pointer in board coordinates. A visitor can receive a remote cursor before moving their own. | [Presence and cursors](test/e2e/presence-cursors.spec.js) / [membership](test/e2e/board-presence.redis.spec.js) / [idle receiving peer](test/e2e/board.cluster.spec.js) |
| Connection state and banners | The shell distinguishes disconnected, reconnecting and degraded service, and exposes background suspension in its status control. Rejoining a board restores scoped subscriptions and peer-visible updates. | [Shell states](src/routes/+layout.svelte) / [connection](test/e2e/websocket.spec.js) / [participation](test/e2e/board-participation.spec.js) / [recovery](test/e2e/resilience.spec.js) / [server restart](test/e2e/board-restart.spec.js) |
| Identity and appearance | The same browser retains its visitor identity. Theme changes apply to the shell. Responsive controls and labels remain available on small screens. | [Identity and theme](test/e2e/identity-theme.spec.js) / [mobile](test/e2e/mobile.spec.js) / [accessible names](test/e2e/accessible-names.spec.js) / [touch targets](test/e2e/touch-targets.spec.js) |

### Board traffic during sustained movement

The [cursor session](test/e2e/board-cursors.spec.js) runs in the main browser suite. Two visitors alternate note edits and 15-second turns moving the pointer, then move together for 30 seconds. Both browsers check the note and roster across the handovers. The test samples painted arrow positions, checks that old positions clear and requires the original connections to survive.

The `BOARD_TRAFFIC` log counts application WebSocket payloads in both directions after the initial snapshots and cursor negotiation. Counts include control traffic, notes and presence. They exclude transport headers and compression. Movement must stay binary. The final simultaneous window requires over five binary frames per second in each direction and scales the totals by 60 divided by the number of pointer steps per browser. This gives a 60 Hz input budget even when a busy browser delivers fewer steps.

| Per browser | Frames per second | Payload per second |
|---|---:|---:|
| Sent | Under 64 | Under 2 KiB |
| Received | Under 128 | Under 6 KiB |

The browser coalesces moves to one position per repaint. The server groups pending positions by topic and clips them to each viewport. The visible set can include the sender's own position, which the overlay filters out. This keeps one shared update format for recipients with overlapping views. Two movers can land in separate flushes, so the receive budget allows two frames per step plus control traffic.

## Shared editor and Kanban traffic

The [shared document test](test/e2e/shared-documents.cluster.spec.js) opens both examples on two isolated replicas. Every four seconds a visitor changes the text and renames a card. The next visitor takes over after both editor panels and the card agree on both replicas. Over 32 turns each visitor writes through both editor panels. All four sockets must stay open.

The `DOCUMENT_TRAFFIC` log measures application payloads after initial sync. Each pair of turns gives each visitor one local and one remote edit per example. Limits below are averages per pair for short edits, including control traffic. The editor carries extra presence updates for the two selection modes.

| Per browser and pair of turns | Frames sent | Payload sent | Frames received | Payload received |
|---|---:|---:|---:|---:|
| Editor | 6 | 1 KiB | 10 | 2 KiB |
| Kanban | 3 | 1 KiB | 3 | 1 KiB |

The document client submits edits through the update RPC. The test counts JSON update calls and binary sends separately and requires binary changes from the peer. Socket replacements, missing edits and budget overruns fail the test. The report stores counts and sizes only.

## Shared streams on separate replicas

Run `npm run test:e2e:cluster -- shared-streams shared-feeds shared-orders shared-timers shared-controls` with disposable local services. Each test opens two browsers on separate replicas for at least two minutes. Writers alternate. A pair of turns gives each browser one turn as writer and one as observer. The limits below are averages per browser after initial sync. A closed or replacement socket fails the steady-state check.

| Page | Sent per pair (frames / KiB) | Received (frames / KiB) | Receive interval |
|---|---:|---:|---|
| Chat | 4 / 1 | 8 / 2 | Pair |
| Offline guestbook | 4 / 1 | 6 / 2 | Pair |
| Todos | 6 / 1.5 | 12 / 4 | Pair |
| Top K | 8 / 1 | 28 / 12 | Second |
| Counter resume | 4 / 0.5 | 2 / 0.5 | Second |
| From sequence | 4 / 0.5 | 2 / 0.5 | Second |
| Checkout | 7 / 1.5 | 10 / 2 | Pair |
| News | 8 / 1 | 32 / 32 | Second |
| Alarms | 12 / 2 | 24 / 24 | Pair |
| Jobs | 6 / 1 | 6 / 4 | Second |
| Flags | 4 / 1 | 8 / 3 | Pair |
| Schema evolution | 4 / 1 | 8 / 3 | Pair |
| Cluster cron | 2 / 0.5 | 4 / 1 | Second |

- [Chat, guestbook and todos](test/e2e/shared-streams.cluster.spec.js) run 32 turns four seconds apart. Each message and entry reaches both histories. Each todo passes through creation, a peer toggle and deletion. After measurement the guestbook must also reconcile an offline entry and a missed write.
- [Leaderboards and replay](test/e2e/shared-feeds.cluster.spec.js) run 16 turns 8.1 seconds apart. Top K changes speed and bias, and up to four replicas publish four time windows. The counter and sequence feed tick once a second. Each visitor resets the counter and pauses and resumes the feed to recover a gap.
- [Orders and News](test/e2e/shared-orders.cluster.spec.js) run 14 turns 9.4 seconds apart. Checkout sends five requests and receives five replies plus shared count updates. News publishes a signed headline and changes speed. Story lists and multiple ranking windows account for its larger receive budget.
- [Alarms and jobs](test/e2e/shared-timers.cluster.spec.js) run 16 turns 8.1 seconds apart. A scheduled alarm moves from pending to the shared log once. Each short job returns a receipt, reports completion on both pages and is cleared by the peer. Periodic queue updates continue between submissions.
- [Flags, schema evolution and cluster cron](test/e2e/shared-controls.cluster.spec.js) run 32 turns four seconds apart. Both visitors see each new banner in the editor and on the page. A counter increment updates both schema versions. The read-only ticker adds and retires rows each second. Both visitors must see the same uninterrupted sequence and the same publisher for each tick.

These pages use JSON for control messages, subscriptions and ordinary RPCs. The tests count named outgoing calls, binary frames and total WebSocket payload bytes in each direction, including replies and control traffic. The reports omit message contents. They exclude transport headers and HTTP requests such as the News webhook. Top K, News and Alarms use public sessions. The other ten pages check shared behavior between Acme and Globex sessions.

The sequence feed also logs the requested and returned cursor, buffer epoch, replay flag and row count. A separate local test clears the Acme buffer during a pause. The client must reload the missing rows when the epoch changes, then use replay for the next gap in the new epoch.
