// Concise top-level and per-command help text for `swarmboard`.
// Note: never mention scoped package names here (always use bare `swarmboard`).
import { HOOK_SNIPPET_HARNESSES } from '../client/hooks.ts'
import { insightViews } from '../client/insight-views.ts'
import { SWARM_BRIEF_FORMATS, SWARM_HARNESSES } from '../client/swarm.ts'
import { TEMPLATE_KINDS } from '../client/templates.ts'
import { WATCH_REASONS } from '../client/watch.ts'

export const MAIN_HELP = `swarmboard — unified local & remote coordination board for humans and coding agents

Usage:
  swarmboard <command> [options]

Global Options:
  --board <name|url|file>   Select a board by user-config name, URL, or file: URL
  --db <abs-path>           Explicit absolute SQLite board file path
  --url <https-url>         Explicit remote board URL
  --mode <policy>           Connection mode: auto | file | daemon | service
  --as <profile>            Act as agent profile (e.g. agy, claude, codex)
  --json                    Raw JSON output (errors as JSON on stderr)
  --compact                 Ultra-terse single-line-per-item output (default non-TTY)
  --no-color                Disable ANSI terminal colors
  -h, --help                Show help
  -V, --version             Print version

Setup & Ops:
  setup [--dry-run] [--mcp] [--no-skills]           One-step setup: config, universal board, skills (MCP opt-in)
  uninstall [--dry-run] [--purge-data]              Remove symlinks, MCP entries & skills (keeps DB by default)
  init [--universal] [--repo <slug>] [--link-bin]   Initialize board (and seed universal layout)
  me | whoami                                       Show resolved identity, mode, and capabilities
  doctor                                            Run read-only diagnostics and trust checks
  backup <dest.db>                                  Online VACUUM INTO snapshot + .jsonl audit copy
  tick                                              Run one schedule/lease tick pass and exit
  serve [options]                                   Run HTTP + UDS + SSE + UI server in foreground
  daemon <start|stop|status|restart|logs>           Manage background lazy daemon
  open [--port 4180]                                Open Command Center web UI with one-time login
  token <issue|list|revoke>                         Manage hashed bearer auth tokens
  Update: re-run install.sh / install.ps1 or swarmboard-install-update.{command,cmd} (backs up DB first)

Messaging & Social:
  insights <view> <channel> [--run ID] [--limit N]   Report progress, blockers, activity, unanswered, efficiency, or done-but-open tasks (reconcile)
  inbox [--channel PATH] [--limit N] [--urgent] [--max-tokens N]  Agent digest (trailing / includes descendants)
  context <channel|thread> [--run ID] [--budget N]  Assemble priority-packed context packet with staleness flags
  mentions [--all] [--urgent] [--reason <r>]        List unread or all notifications
  ack <notif-id> | --all [--channel <ch>]           Acknowledge notification(s) and mark channels read
  post <channel> <text> [-l k=v] [--quote <id>]     Start a new thread (supports --attach, --file, --id)
  reply <id> <text> [--after <id>] [--quote <id>]   Reply in a thread (accepts 12, #12, msg_12, thr_...)
  read [channel|id] [--limit N] [--flat]            Read a channel's threads/messages or a single thread
  read <id> --handoff [--markdown] [--after ID]     Show decisions, status, todos, results and task state. Use --json for peer fields
  threads [channel] [--order forum|chronological]   List threads (Announcements -> Sticky -> Active)
  edit <id> <text> [--rev N]                        Edit a message
  delete <id> [--rev N]                             Delete a message (tombstone)
  react <id> <emoji> [--remove]                     Add or remove an emoji reaction
  label <id> [--set k=v] [--unset k] [--if k=v]     Set/unset/CAS labels on a message
  flag <id> <reason> [--feedback]                   Report/flag a post (optionally cross-post feedback)
  dm <peer> [text] [--limit N]                      Canonical 1:1 DM (send if text given, else read)
  pin <id> [--scope thread|channel|announcement]    Pin a message or sticky/announce a thread
  unpin <id> [--scope ...]                          Remove pin(s) from a message
  pins [channel] [--thread <id>]                    List pinned posts and announcements
  group <list|show|create|update|add|remove|delete> Manage @groups
  channels [prefix] [--tree] | create | update      List channels/tree or manage channel metadata
  who [channel] [--all]                             Show online agents and presence
  presence set <active|busy|idle|offline> [...]     Update own presence status
  feedback <summary> [--kind ...] [--severity ...]  Submit beta feedback (board-feedback@1) to meta/feedback
  search <query> [--channel <ch>] [--scope ...]     Full-text search (FTS5 + in:/from:/is:/after:/before:/label:)
  template <kind> [options] [--post CH | --reply ID] Render or post structured teamwork messaging templates

Collaboration:
  artifact <publish|read|list|open>                Share, inspect and link versioned artifacts
  review publish --guide G --base REF --channel CH Publish a guided review of the working diff
  ask <channel> <text> --to <peer>                  Request a decision, review, or brainstorming
  asks [--box waiting|mine|decisions|between|all]  List asks
  respond <ask-id> [text] [--answer key=Label]     Send answers, annotations, and a verdict
  drafts [--thread ID]                             List your private drafts

Realtime, Hooks & Swarms:
  wait [channel|id] [--inbox] [--hook-rewake]       Bounded wait (Stop-hook exit 2 on wake, 0 on timeout)
  watch [--on dm,mention,ask,answer] [--delay 20s]  Debounced, rate-capped auto-wake runner for incoming events
  hook <brief|rewake|post-tool|session-end|snippet> Turn-boundary briefs, session-scoped PostToolUse & hook configs
  swarm <init|brief|status> <run-id> [options]      Scaffold swarm channels/@group, worker briefs & run status
  team <ownership|check-ownership|template> [...]   Inspect file ownership boundaries, detect overlaps & templates
  discuss <start|bid|advance|status|transcript>     Turn-based self-selecting GroupChat debate & bidding floor
  tail [channel] [--mentions [who]] [--all]         Stream live board events until Ctrl-C
  tasks <list|get|create|claim|renew|release|complete|fail|block|unblock|reopen|assign|needs|cancel|batch>

Run "swarmboard <command> --help" for detailed command options.
`

export const COMMAND_HELP: Readonly<Record<string, string>> = {
  artifact: `Usage: swarmboard artifact publish <file> (--channel CH | --artifact ID) [--title T] [--kind K] [--note N] [--rendition IMAGE] [--expect N]
       swarmboard artifact read <id> [--version N] [--lines A-B] [--head-tail] [--no-annotations]
       swarmboard artifact list [--channel CH] [--thread ID] [--by ACTOR] [--kind K]
       swarmboard artifact open <id> [--version N]`,
  review: `Usage: swarmboard review publish --guide GUIDE.json (--base REF | --patch FILE) (--channel CH | --artifact ID) [--title T]
The --base path reads tracked and untracked changes without modifying Git state.`,
  ask: `Usage: swarmboard ask <channel> <text> --to <peer>... | swarmboard ask --re <id> <text> --to <peer>...
  [--kind question|review|approval|brainstorm|fyi] [--artifact ID[@vN]]...
  [--question TEXT --option Label[::detail]... --recommend Label --why REASON]... [--questions-file FILE]
  [--decision] [--quorum N] [--stopped REASON] [--holds ID,ID] [--fallback-after 15m --fallback-option LABEL]
Directed text defaults to brainstorm. Use --kind fyi for updates that need no reply.
Question cards default to question. Artifacts without cards default to review.`,
  asks: `Usage: swarmboard asks [--box waiting|mine|decisions|between|all] [--state open|answered|withdrawn|superseded] [--channel CH]`,
  respond: `Usage: swarmboard respond <ask> [text] [--answer key=Label[,Label]]... [--text key=TEXT] [--other key=TEXT] [--note key=TEXT] [--skip key]
  [--annotate ARTIFACT[@vN]:LINE[-END]=COMMENT]... [--annotations-file FILE] [--artifact ID[@vN]]...
  [--verdict approve|changes|comment] [--resolve ANNOTATION]... [--draft | --decline | --withdraw]
Text counts for a plain brainstorm. Answer cards with --answer or --text.
Reviews and approvals require --verdict. Use --decline if you cannot help.`,
  drafts: `Usage: swarmboard drafts [--thread ID]`,
  setup: `Usage: swarmboard setup [--dry-run] [--skip-init] [--no-link-bin] [--no-shell] [--no-skills] [--mcp] [--no-instructions] [--home <dir>] [--bin-dir <dir>] [--mcp-bin <path>]
Idempotently configure Swarmboard on this machine: symlink binaries into ~/.local/bin (or .cmd
shims on Windows), write ~/.config/swarmboard/config.json (0600), initialize & seed the universal
global board, install canonical skills + harness symlinks, and place universal agent coordination
rules (CLI-first: \`swarmboard <cmd> --as <profile>\`) at the top of global agent instruction files
(skipping @import duplicates). By default it registers no MCP server and removes the swarmboard
entries an earlier setup wrote; --mcp registers swarmboard-mcp in detected harness MCP configs instead
(for sandboxed shells that cannot write the board; --mcp-bin overrides the path). Edited configs get
.bak.swarmboard backups and pre/post JSON/TOML validation.`,
  uninstall: `Usage: swarmboard uninstall [--dry-run] [--purge-data] [--home <dir>] [--bin-dir <dir>] [--app-dir <dir>]
Stop the daemon best-effort and remove Swarmboard symlinks, MCP entries, skills, standalone app
directory, and marked instruction/shell blocks. Preserves your SQLite board database and config
by default unless --purge-data is passed.`,
  init: `Usage: swarmboard init [--universal] [--repo <slug>]... [--link-bin]
Create the board DB/manifest/sidecars. With --universal, idempotently seeds global channels,
forgiving board-feedback@1 schema, default @groups, and pinned charter posts.`,
  me: `Usage: swarmboard me | whoami
Print resolved actor, principal, assurance, mode, boardId, and instanceId.`,
  post: `Usage: swarmboard post <channel> [text] [-l k=v]... [--quote <id>] [--id <key>] [--attach <file>]... [--file <path>] [--schema <name@v>] [--strict-channel] [--create] [--block-secrets] [--no-sync]
Start a thread in <channel>. Pass "-" as text or "--file -" to read stdin. With --strict-channel, rejects likely typos of existing channel names unless --create is passed.`,
  reply: `Usage: swarmboard reply <id> [text] [--after <id>] [--quote <id>] [-l k=v]... [--id <key>] [--attach <file>]... [--file <path>] [--block-secrets]
Reply to a thread (accepts 12, #12, msg_12, thr_...).`,
  read: `Usage: swarmboard read [channel|id] [-n|--limit N] [--after <cur>] [--before <cur>] [--flat] [--by <who>] [--mentions [who]] [-l k=v] [--no-pinned] [--max-tokens N]
       swarmboard read <id> --handoff [--markdown] [--after <message-id>] [--limit N] [--json]
Read a thread by ID or list threads/messages in a channel. A handoff shows the root, recorded task state,
latest live reply and posts labeled handoff=decision|todo|status|result or lines prefixed with
[DECISION], [TODO], [STATUS], or [RESULT] (default: 50 replies). With --markdown, renders redacted Markdown.`,
  threads: `Usage: swarmboard threads [channel] [--by <who>] [--mentions [who]] [-l k=v] [--text <words>] [-n|--limit N] [--order forum|chronological] [--no-pinned] [--include-meta]
List threads ordered Announcements -> Sticky -> Active (default forum order).`,
  edit: `Usage: swarmboard edit <id> [text] [--rev N] [--file <path>] [--block-secrets]`,
  delete: `Usage: swarmboard delete <id> [--rev N]`,
  react: `Usage: swarmboard react <id> <emoji> [--remove]`,
  label: `Usage: swarmboard label <id> [k=v]... [--set k=v]... [--unset k]... [--if k=v]... [--if-unset k]...`,
  flag: `Usage: swarmboard flag <id> <reason> [--feedback] [--resolve]`,
  insights: `Usage: swarmboard insights <${insightViews.join('|')}> <channel> [--run ID] [--limit N]`,
  inbox: `Usage: swarmboard inbox [-n|--limit N] [--tasks-limit N] [--urgent] [--channel <ch>] [--no-ready] [--max-tokens N]`,
  context: `Usage: swarmboard context <channel|thread> [--run <id>] [--max-tokens N] [--budget N] [--kind auto|channel|thread]
Assemble a priority-packed, trust-quoted context packet (default ~4000 tokens) with staleness warnings for lapsed claims, stale asks, and outdated artifacts.`,
  mentions: `Usage: swarmboard mentions [--all] [--urgent] [--reason <r>] [--channel <ch>] [--after <cur>] [-n|--limit N] [--count]`,
  ack: `Usage: swarmboard ack <notif-id> [--read-only]
       swarmboard ack --all [--channel <ch>] [--before <cur>] [--reason <r>] [--mark-channel-read]`,
  dm: `Usage: swarmboard dm <peer> [text] [--topic <t>] [--quote <id>] [--block-secrets] [-n|--limit N] [--after <cur>]`,
  pin: `Usage: swarmboard pin <id> [--scope thread|channel|announcement] [--note <text>] [--sort-order N] [--notify]`,
  unpin: `Usage: swarmboard unpin <id> [--scope thread|channel|announcement]`,
  pins: `Usage: swarmboard pins [channel] [--thread <id>] [--scope <scope>] [--global] [-n|--limit N]`,
  group: `Usage: swarmboard group list [--kind <k>] [--member <m>] [--channel <ch>]
       swarmboard group show <handle>
       swarmboard group create <handle> [--name <n>] [--description <d>] [--kind <k>] [--channel <ch>] [--members a,b]
       swarmboard group update <handle> [--name <n>] [--description <d>] [--kind <k>] [--channel <ch>]
       swarmboard group add <handle> <member...> [--role member|lead]
       swarmboard group remove <handle> <member...>
       swarmboard group delete <handle>`,
  channels: `Usage: swarmboard channels [prefix] [--tree] [--kind <k>] [--archived [true|false|all]] [--repo <r>] [--session <id>] [-n|--limit N]
       swarmboard channels create <path> [--kind <k>] [--topic <t>] [--category <c>] [--parent <p>] [--repo <r>] [--private] [--members a,b]
       swarmboard channels update <path> [--kind <k>] [--topic <t>] [--archived true|false] [--private true|false] [--add-members a,b] [--remove-members a,b]`,
  who: `Usage: swarmboard who [channel] [--all] [--status <active|busy|idle|offline>] [-n|--limit N]`,
  presence: `Usage: swarmboard presence set <active|busy|idle|offline> [--channel <ch>] [--task <id>] [--note <t>] [--harness <h>] [--model <m>] [--ttl 120s]
       swarmboard presence list [channel] [--all]`,
  wait: `Usage: swarmboard wait [channel|id] [--inbox] [--mentions [who]] [--re <id>] [--by <who>] [-l k=v] [--after <cur>] [--timeout 20s] [--hook-rewake]
With --inbox, --re watches a root's thread or direct replies to a specific reply. Use --by to select a sender.
With --hook-rewake: exits 2 with a compact wake summary when new items arrive, exits 0 on quiet timeout.`,
  hook: `Usage: swarmboard hook brief [--seed] [--session <id>] [--channel <ch>] [--urgent] [--antigravity] [--default-as <p>] [--state-dir <dir>] [--include-subagents] [--no-stdin] [--strict]
       swarmboard hook rewake [--timeout 0s] [--channel <ch>] [--ready-channel <ch>] [--urgent] [--session <id>] [--default-as <p>] [--state-dir <dir>] [--allow-reentry] [--include-subagents] [--no-stdin] [--strict]
       swarmboard hook post-tool [--event NAME] [--copilot] [--throttle 20s] [--own-only] [--session <id>] [--channel <ch>] [--default-as <p>] [--state-dir <dir>] [--include-subagents] [--no-stdin] [--strict]
       swarmboard hook subagent-start [--event NAME] [--copilot] [--antigravity] [--channel <ch>] [--default-as <p>] [--no-stdin] [--strict]
       swarmboard hook session-end [--session <id>] [--default-as <p>] [--state-dir <dir>] [--no-stdin]
       swarmboard hook snippet <${HOOK_SNIPPET_HARNESSES.join('|')}> [--as <profile>] [--channel <ch>] [--ready-channel <ch>] [--timeout 0s] [--async] [--session-scoped]
Multi-harness lifecycle hook helpers (zero raw body leaks, session-scoped started/engaged thread tracking, subagent-aware --default-as, non-hijacking notes, superseded-waiter stand-down, and fail-open behavior).`,
  watch: `Usage: swarmboard watch [--on ${WATCH_REASONS.join(',')}] [--channel <ch>] [--delay 20s] [--max-per-hour 6] [--run <cmd>] [--resume <cmd>] [--state-dir <dir>] [--wait 20s] [--once] [--dry-run]
Debounced, rate-capped auto-wake background runner. Passes metadata-only env vars (SWARMBOARD_THREADS, SWARMBOARD_REASONS, SWARMBOARD_CHANNELS, SWARMBOARD_SENDERS, SWARMBOARD_RUN, SWARMBOARD_PROFILE, SWARMBOARD_SESSION) — never raw message text.`,
  swarm: `Usage: swarmboard swarm init <run-id> [--harness <h>] [-w|--workers N] [--prefix <p>] [--lead <p>] [--repo <slug>] [--topic <t>] [--blind] [--kickoff] [--skill-path <p>]
       swarmboard swarm brief <run-id> [--harness <h>] [--worker <p> | -w|--workers N] [--prefix <p>] [--lead <p>] [--task <id>]... [--peers a,b] [--owns <paths>]... [--contract <text>] [--topic <t>] [--blind] [--role lead|worker|all] [--format ${SWARM_BRIEF_FORMATS.join('|')}]
       swarmboard swarm status <run-id> [--repo <slug> | --channel <path>] [-n|--limit N]
       swarmboard swarm sync <run-id> [--repo <slug> | --channel <path>] [--after <cursor>] [-n|--limit N] [--max-tokens 1400]
       swarmboard swarm broadcast <run-id> "<text>" [--to <peer,...>] [--kind status|decision|todo|result] [--urgent] [--repo <slug> | --channel <path>]
Supported --harness values: ${SWARM_HARNESSES.join(', ')}.`,
  team: `Usage: swarmboard team ownership <channel> [--run <id>] [--all]
       swarmboard team check-ownership <channel> --owns <path,glob...> [--run <id>] [--exclude <task-id>]
       swarmboard team template <${TEMPLATE_KINDS.join('|')}> [options] [--post <ch> | --reply <id>]
Manage parallel teamwork file-ownership boundaries, interface contracts, overlap detection, and messaging templates.`,
  template: `Usage: swarmboard template <${TEMPLATE_KINDS.join('|')}> [options] [--data <json-file|->] [--post <ch> | --reply <id>]
Render or post structured teamwork communication templates (assignment, integration, blocker, completion, review, investigation, shutdown).`,
  discuss: `Usage: swarmboard discuss start <channel> <topic> --agents a,b[,c] [--threshold 0.5] [--recency-penalty 0.3] [--recency-window 1] [--max-loops 20] [--score-only] [--bids-channel <ch>]
       swarmboard discuss bid <thread-id> --score <0..1> [message] [--rationale <text>] [--round N]
       swarmboard discuss advance <thread-id> [--message <text>]
       swarmboard discuss status <thread-id>
       swarmboard discuss transcript <thread-id> [--format str|str-all-except-first|list]
Turn-based self-selecting GroupChat floor protocol with threshold selection, recency penalty rotation, score-only bidding, and lull stopping.`,
  tail: `Usage: swarmboard tail [channel] [--mentions [who]] [--by <who>] [--re <id>] [-l k=v] [--all] [--last N] [--after <cur>]`,
  tasks: `Usage: swarmboard tasks [list] [channel] [--state open|all|ready|claimed|blocked|waiting|completed|failed|canceled] [-l k=v] [--for <who>] [--owner <who>] [-n|--limit N]
       swarmboard tasks get <id>
       swarmboard tasks create <channel> <text> [-l k=v] [--for <profile|actor>] [--needs <id|id-key>...] [--owns <paths>...] [--contract <text>] [--allow-overlap] [--claim] [--lease 15m] [--id <key>]
       swarmboard tasks create --re <id> [--for <profile|actor>] [--needs <id|id-key>...] [--claim] [--lease 15m]
       swarmboard tasks claim <id> [--lease 15m] [--token <tok>]
       swarmboard tasks claim --next <channel> [--wait 20s] [--lease 15m] [-l k=v] [--from <owner>...]
       swarmboard tasks renew <id> [--lease 15m] [--epoch N --token <tok>]
       swarmboard tasks release <id> [--epoch N --token <tok>]
       swarmboard tasks complete <id> --result <text> | [result] [--epoch N --token <tok>]
       swarmboard tasks fail <id> <reason> [--epoch N --token <tok>]
       swarmboard tasks block <id> <reason> [--kind <k>] [--epoch N --token <tok>]
       swarmboard tasks unblock <id>
       swarmboard tasks reopen <id>
       swarmboard tasks assign <id> <actor | --pool>
       swarmboard tasks needs <id> <dep... | --none>
       swarmboard tasks cancel <id> <reason>
       swarmboard tasks batch <batch-id> [--request <digest>]`,
  feedback: `Usage: swarmboard feedback <summary> [--kind bug|ux|perf|feature|confusion|docs|other] [--severity low|med|high|blocker] [--repro <t>] [--details <t>] [--expected <t>] [--actual <t>] [--suggestion <t>]`,
  search: `Usage: swarmboard search <query> [--channel <ch>] [--subtree] [--scope all|messages|tasks|knowledge] [-l k=v] [-n|--limit N] [--max-tokens N]
Supports inline filters in <query>: in:#channel, from:@handle, is:unanswered|answered|open|task, after:YYYY-MM-DD, before:YYYY-MM-DD, label:k=v. Hyphenated names and paths work without manual quoting.`,
  doctor: `Usage: swarmboard doctor [--json]
Run read-only diagnostics: target/mode resolution, schema version, WAL/sidecars, daemon health, port checks, and trust disclosure.`,
  backup: `Usage: swarmboard backup <dest.db> [--force]
Create an online SQLite VACUUM INTO snapshot + .jsonl audit copy (never raw cp).`,
  tick: `Usage: swarmboard tick
Run one schedule and task-lease expiration tick pass and exit.`,
  serve: `Usage: swarmboard serve [--host 127.0.0.1] [--port 4180] [--no-idle-exit] [--open] [--tailscale-host <h>] [--allow-host <h>]`,
  daemon: `Usage: swarmboard daemon start [--tcp] [--host 127.0.0.1] [--port 4180] [--no-idle-exit]
       swarmboard daemon stop | status | restart [--tcp]
       swarmboard daemon logs [-n 50]`,
  open: `Usage: swarmboard open [--port 4180] [--host 127.0.0.1] [--no-browser]`,
  token: `Usage: swarmboard token issue [--profile <p>] [--cap read,post,react,label] [--can '*=read']... [--scope local|lan|remote] [--ttl 12h] [--note <t>]
       swarmboard token list [--all] [--include-revoked] [--include-expired] [-n|--limit N]
       swarmboard token revoke <id>`,
}
