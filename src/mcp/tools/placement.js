// @ts-check
// MCP tools that place a new chat in the lineage: suggest_placement says where it probably belongs
// and why; link_session records the link the user agreed to. The managed instruction block asks
// assistants to call suggest_placement at the start of a new chat (src/core/handoff.js).
//
// link_session writes one record to the project's lineage graph (in .carrycontext, never a project
// file), `by: user`, and only when the assistant says the user confirmed it.
const { registerTool, ToolError } = require('../registry');
const { openGraph } = require('../../core/graph/store');
const { isTag } = require('../../core/graph/tags');
const { getProvider } = require('../../providers');
const { resolveChat } = require('../../core/placement/detect');
const { scoreChat, candidateTexts, labelOf } = require('../../core/placement/score');
const { PLACE_TYPES, needsPlacement, placements, unconfirmed, place, keepAsNew } = require('../../core/placement/record');

/** @typedef {import('../../core/graph/model').Node} Node */
/** @typedef {import('../../core/graph/store').GraphStore} GraphStore */

const SESSION = { type: /** @type {'string'} */ ('string'), description: 'The chat: a CarryContext tag (cc-xxxxxx) or a session id (full, or its first 8 characters). Leave it out for the newest chat in this project, which is usually yours.', maxLength: 200 };
const words = (type) => (type === 'part_of' ? 'is part of' : type === 'root' ? 'starts a new thread' : type);
const who = (e, threshold = 0.9) =>
  e.by === 'user' ? 'set by the user' : e.by === 'explicit' ? 'from a tag in its first messages' : e.by === 'import' ? 'from a saved file' : `${e.confidence >= threshold ? 'linked automatically' : 'a guess'}, confidence ${e.confidence}`;
const call = (session, target, type) => `\`link_session\` with \`${JSON.stringify({ session, target, type, user_confirmed: true })}\``;

/** "**cc-abc123** · Build the importer (claude, `main`)" */
function chatLine(/** @type {Node} */ n) {
  const a = n.attrs;
  const where = [n.kind === 'external' ? a.url : a.provider, a.branch && `\`${a.branch}\``].filter(Boolean).join(', ');
  return `**${n.id}** · ${a.title || a.name || '(no title yet)'}${where ? ` (${where})` : ''}`;
}

/** The chat a call names, or a ToolError saying what to give. */
async function chatFor({ project, config }, session) {
  const graph = openGraph(project.cwd);
  const found = await resolveChat({ cwd: project.cwd, config, graph, getProvider, session });
  if ('error' in found) throw new ToolError(found.error);
  return { graph, ...found };
}

registerTool({
  name: 'suggest_placement',
  title: 'Suggest where a chat belongs',
  description:
    'Where a new chat belongs in this project\'s history: the earlier chat it most likely continues, or the task it is part of, up to 3 suggestions with a score from 0 to 1 and the reasons. Call it at the start of a new chat. Offer the suggestions to the user, and call link_session only after they agree.',
  properties: { session: SESSION },
  writes: true, // records the chat's own session node, as saving a handoff does
  idempotent: true, // the same call again records nothing new
  async run(ctx, { session }) {
    const mode = ctx.config.lineage?.placement || 'ask';
    if (mode === 'off') return 'Placement suggestions are turned off (carrycontext.lineage.placement is "off"). Nothing to do.';
    const { project } = ctx;
    const { graph, node, chat } = await chatFor(ctx, session);
    const threshold = ctx.config.lineage?.placementAutoThreshold ?? 0.9;
    const out = [`# Where this chat belongs · ${project.name}`, '', `This chat: ${chatLine(node)}`, ''];

    const placed = placements(graph, node.id).map((p) => p.edge);
    const guesses = unconfirmed(graph, node.id, threshold);
    if (!needsPlacement(graph, node.id, { threshold })) {
      if (!placed.length) return [...out, 'The user already decided not to place it. Nothing to ask.'].join('\n');
      out.push('It is already placed. Nothing to ask:');
      for (const e of placed) {
        const target = e.to === node.id ? null : graph.getNode(e.to);
        out.push(`- it ${words(e.type)}${target ? ` ${labelOf(target)}` : ''} (${who(e, threshold)})`);
      }
      return out.join('\n');
    }

    const s = scoreChat(graph, chat, { texts: candidateTexts(project.cwd, graph), threshold });
    if (guesses.length) {
      out.push('CarryContext guessed this, and the user hasn\'t confirmed it:');
      for (const e of guesses) out.push(`- it ${words(e.type)} ${labelOf(/** @type {Node} */ (graph.getNode(e.to)))} (${who(e, threshold)})`);
      out.push('Confirming a suggestion keeps the link as the user\'s; choosing another one removes the guess.', '');
    }
    if (!s.candidates.length) {
      out.push('No earlier chat or task in this project matches it.', `Suggest keeping it as the start of a new thread: ${call(node.id, node.id, 'root')}.`);
    } else {
      out.push('Suggestions, best first:');
      s.candidates.forEach((c, i) => {
        out.push(`${i + 1}. It ${words(c.type)} ${labelOf(c.target)} · score ${c.score.toFixed(2)} · ${c.reasons.join('; ')}`, `   To record it: ${call(node.id, c.target.id, c.type)}`);
      });
      out.push(`Or keep it as the start of a new thread: ${call(node.id, node.id, 'root')}.`);
    }
    out.push('', 'Offer these to the user in one short question. Call link_session only after they agree, with user_confirmed: true. If they don\'t answer or say no, do nothing.');
    return out.join('\n');
  },
});

registerTool({
  name: 'link_session',
  title: 'Link a chat in the lineage',
  description:
    'Record where a chat belongs, as the user chose: "continues" an earlier chat, "part_of" a task, plan or thread, "related" to another chat, or "root" (a new thread; target is the chat itself). Only after the user agreed: set user_confirmed to true. The user can undo it in VS Code (CarryContext: Undo Placement).',
  properties: {
    session: SESSION,
    target: { type: 'string', description: 'The tag (cc-xxxxxx) it continues, is part of or is related to. For "root", the chat\'s own tag.', maxLength: 20 },
    type: { type: 'string', description: `One of: ${PLACE_TYPES.join(', ')}.`, maxLength: 20 },
    user_confirmed: { type: 'boolean', description: 'true only when the user agreed to this link in the conversation.' },
  },
  required: ['target', 'type', 'user_confirmed'],
  writes: true,
  idempotent: true, // linking again to the same target adds nothing
  async run(ctx, { session, target, type, user_confirmed }) {
    if (user_confirmed !== true) throw new ToolError('Ask the user first. Call link_session only after they agree, with user_confirmed: true.');
    if (!PLACE_TYPES.includes(type)) throw new ToolError(`"${type}" is not a link type. Use one of: ${PLACE_TYPES.join(', ')}.`);
    if (!isTag(target)) throw new ToolError(`"${target}" is not a CarryContext tag. Tags are "cc-" and 6 or 8 characters, like cc-8583p0.`);
    const { graph, node } = await chatFor(ctx, session);
    const threshold = ctx.config.lineage?.placementAutoThreshold ?? 0.9;
    try {
      if (type === 'root') {
        if (target !== node.id) throw new Error(`A "root" link keeps the chat as a new thread: give its own tag, ${node.id}, as the target.`);
        keepAsNew(graph, node.id, { threshold });
        return `Recorded: ${node.id} starts a new thread (set by the user).`;
      }
      const { removed } = place(graph, { session: node.id, target, type, threshold });
      const to = /** @type {Node} */ (graph.getNode(target));
      return `Recorded: ${node.id} ${words(type)} ${labelOf(to)} (set by the user).${removed.length ? ` The guess it replaces was removed (${removed.length}).` : ''}`;
    } catch (e) {
      throw new ToolError(e.message);
    }
  },
});

module.exports = {};
