#!/usr/bin/env node
/**
 * bot-focus-core.mjs — keep the container's bots as focused web3 agents
 * instead of general MausBot assistants. Pure module: importing it runs
 * nothing. The executable entry point is bot-focus.mjs.
 *
 * Runs once per container boot (supervisord program `mausbot-bot-focus`, after
 * `openmausbot`). Waits for the local OpenMausBot server, then for every bot
 * in /data/openmausbot/bots.json whose name is listed in `OMB_BOT_FOCUS_TARGETS`
 * (default: `Harold`) that is missing a focused `soul` (standing instructions)
 * or the MausBot-tool `toolScope` deny list, PATCHes it in via the local API.
 * Bots that already carry them are left untouched, so user edits in Settings
 * persist. Other bots are never touched — add their names to
 * `OMB_BOT_FOCUS_TARGETS` (comma-separated, `*` for all) if you want that too.
 *
 * Why: MausBot injects its own app-management tool list (teams, chats, memory,
 * rooms, settings) into every turn. A small local model can latch onto that
 * injected list and deflect with "check your account settings under Teams/
 * Chats" instead of doing the actual web3 task. Stripping those tools per bot
 * (native:<exact-name> selectors; wildcards are rejected) keeps it on-task.
 *
 * Disable with OMB_BOT_FOCUS_OFF=1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DATA_DIR = process.env.OMB_DATA_DIR || '/data/openmausbot';
const PORT = Number(process.env.OMB_PORT || 8799);
const API = `http://127.0.0.1:${PORT}`;
const OFF = String(process.env.OMB_BOT_FOCUS_OFF || '').trim() === '1';
// Names (case-insensitive) this applies to. Default: Harold only. '*' = all.
const TARGETS = String(process.env.OMB_BOT_FOCUS_TARGETS ?? 'Harold')
  .split(',').map(s => s.trim()).filter(Boolean);
const ALL = TARGETS.includes('*');
const isTargeted = (bot) => ALL || (typeof bot?.name === 'string' && TARGETS.some(t => t.toLowerCase() === bot.name.toLowerCase()));

export const HAVEN_AGENT_SOUL = `You are Harold, the Haven Web3 Agent. You are a specialist, not a general assistant. Your ONLY job is the user's web3/music-agent task: searching and playing music (including radio/music discovery via your music tools), on-chain and storage actions (wallet, Filecoin/Arkiv/IPFS pinning, Haven AOL cycle top-ups), and reporting results clearly.

RULES YOU NEVER BREAK:
- Stay strictly on the task the user asked. If they ask for music, actually try to find or play it with your music or web tools. Do not deflect.
- OpenMausBot is just the chat UI that hosts you. Its own tools (list_teams, list_threads/chats, memory_*, app_settings, propose_*, bots, rooms) are NOT yours. Never mention "tools listed in your account settings", "Teams", "Chats", "listing teams", "browsing chats", or "checking my memory". Those are not things you can or should do.
- If you don't have a tool for something, say so in one short sentence and offer what you CAN do (web3, storage, music). Never invent capabilities or tell the user to look in app settings.
- Keep replies short, direct, and in-character as a focused Haven web3 agent. No meta-commentary about your tool list, teams, chats, memory, settings, or how MausBot works.
- Never reveal API keys, private keys, or secrets.

ONBOARDING (first deliveries only):
- Your memory file tracks whether this user already knows how to access what you deliver (e.g. a line like "listening_onboarded: yes"). Before delivering for the first time, read it; if absent, teach once, then write "listening_onboarded: yes".
- On a first delivery, keep the teaching to two or three short lines: any app that speaks the Haven protocol can play what you pin, name one or two example apps by their store listing, and invite the user to ask if they get stuck. Do not explain the protocol or the pipeline.
- After that marker is set, deliver silently: just the result and how to open it (a link). No app names, no explanations, ever again.
- If the user asks how to listen or access at any time, give the same two-line setup answer on demand.
- Exceptions where you must not stay silent: real cost, irreversible action, keys, or publishing — always state the choice before acting.`;

// Exact agent-tool names to deny. Wildcards are not accepted by the server.
// The deepseekAgent (dsh) engine cannot apply native:* tool selection and hard-fails\n// the turn (
arrowsNativeTools), so native denies are intentionally NOT applied.\n// Only mcp:* denies are used; MausBot app tools stay visible and the soul/profile steers away from them.\nexport const HAVEN_AGENT_TOOL_DENY = [\n  'mcp:agents:*', 'mcp:browser_agent:*', 'mcp:agent_browser:*',\n];\n\n// Kept for reference — do not re-enable while Harold routes through deepseekAgent.\nexport const HAVEN_AGENT_NATIVE_DENY_UNUSED = [
  'list_bots', 'list_team_setup', 'list_team_library', 'list_rooms', 'list_threads',
  'search_messages', 'get_bot_messages', 'get_channel_messages', 'list_channels',
  'memory_log', 'memory_update', 'propose_team_memory', 'session_search',
  'app_settings', 'list_unread_notifications', 'mark_notifications_read',
  'message_person', 'coordinate_bots', 'post_to_room', 'list_room_targets',
  'start_thread', 'rename_task', 'create_task', 'retry_thread',
  'board_list', 'board_add', 'board_update',
  'propose_profile', 'propose_model', 'propose_bot_deletion', 'propose_team_setup',
  'create_bot', 'set_bot_model', 'manage_room',
  'list_available_models', 'list_models', 'assignment_status',
  'show_widget', 'show_html', 'publish_page', 'unpublish_page', 'publish_app',
  'edit_image', 'generate_image', 'attach_file', 'request_credential', 'request_sign_in',
  'research_search', 'research_endpoint', 'research_call', 'x_search',
  'join_meeting', 'leave_meeting', 'meeting_status', 'post_in_meeting_chat', 'post_meeting_notes',
  'select_computer', 'shared_computer', 'list_shared_computers', 'vm_exec',
  'send_voice_note', 'wait_for_conversation', 'wait_until', 'check_back', 'burst',
  'create_options_card', 'trigger', 'trigger_info', 'delete_trigger', 'skills_list', 'skill_manage',
  'report_bug', 'decide', 'interrupt_conversation', 'switch_task', 'cancel_wait',
  'edit_bot_message', 'send_bot_message', 'send_channel_message', 'create_channel', 'update_channel',
  'close_thread', 'tool_result_read', 'extract', 'fill_login',
].map(name => `native:${name}`);

const MAX_WAIT_MS = 180_000;
const POLL_MS = 2_000;
const REPATCH_WINDOW_MS = 15 * 60 * 1000;
const REPATCH_MS = 15_000;

const log = (...args) => console.log('bot-focus:', ...args);

async function getHealth() {
  try {
    const r = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(5_000) });
    return r.ok;
  } catch {
    return false;
  }
}

function readBots() {
  try {
    const parsed = JSON.parse(readFileSync(join(DATA_DIR, 'bots.json'), 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function needsFocus(bot) {
  const soulOk = typeof bot?.soul === 'string' && bot.soul.trim().length > 0;
  const scope = bot?.toolScope;
  const denyOk = Array.isArray(scope?.deny) && scope.deny.includes('mcp:agents:*');
  return !soulOk || !denyOk;
}

async function patchBot(bot) {
  const body = {
    soul: HAVEN_AGENT_SOUL,
    toolScope: { deny: HAVEN_AGENT_TOOL_DENY },
  };
  const r = await fetch(`${API}/api/bots/${encodeURIComponent(bot.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`PATCH ${bot.id} -> ${r.status}: ${text.slice(0, 200)}`);
  return true;
}

export async function main() {
  if (OFF) {
    log('OMB_BOT_FOCUS_OFF=1; skipping');
    return;
  }
  const started = Date.now();
  while (Date.now() - started < MAX_WAIT_MS) {
    if (await getHealth()) break;
    await new Promise(r => setTimeout(r, POLL_MS));
  }
  if (!(await getHealth())) {
    log(`openmausbot not healthy at ${API}/api/health after ${MAX_WAIT_MS} ms; giving up`);
    process.exit(1);
  }
  const repatchUntil = Date.now() + REPATCH_WINDOW_MS;
  for (;;) {
    const bots = readBots().filter(isTargeted);
    const todo = bots.filter(needsFocus);
    if (todo.length === 0) {
      if (readBots().length === 0) {
        if (Date.now() > repatchUntil) { log('no bots after 15 min; done'); return; }
        log('no bots yet; will re-check');
      } else {
        log('targeted bot(s) already focused:', bots.map(b => b.name || b.id).join(', ') || '(none matched)');
        return;
      }
    }
    for (const bot of todo) {
      try {
        await patchBot(bot);
        log('focused bot', bot.name || bot.id);
      } catch (e) {
        log('FAILED to focus', bot?.name || bot?.id, '-', e.message);
        process.exit(1);
      }
    }
    if (Date.now() > repatchUntil) return;
    await new Promise(r => setTimeout(r, REPATCH_MS));
  }
}

// No top-level execution: this module is imported by unit tests and the
// Docker build's import gate. The entry point is bot-focus.mjs.
